import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileReferenceLines } from "@agentkib/conversation-state";
import type { Access } from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";
import type { SessionPlatform } from "../../session-platform";
import {
  isTranscriptLoopback,
  type OpenTranscriptFile,
  type TranscriptLinkActivation,
} from "../../transcript-file-links";
import { livePreviewCopy } from "./live-preview-copy";

type PanelTarget = { scope: string; sequence: number } & (
  | { path: string; lines?: FileReferenceLines }
  | { url: string }
);

export function useTranscriptPanelLinks({
  platform,
  access,
  locale,
  scope,
  online,
  canOpenFile,
  filesOpen,
  setFilesOpen,
}: {
  platform: SessionPlatform;
  access?: Access | null;
  locale: InteractionLocale;
  scope: string;
  online: boolean;
  canOpenFile: boolean;
  filesOpen: boolean;
  setFilesOpen?: (open: boolean) => void;
}) {
  const [target, setTarget] = useState<PanelTarget>();
  const sequence = useRef(0);
  const canPreview = Boolean(
    setFilesOpen &&
    access?.device?.files &&
    platform.preview.canOpen(access) &&
    (platform.kind === "desktop" || online),
  );
  const current = filesOpen && target?.scope === scope ? target : undefined;
  // The file panel stays mounted under an activity preview and consumes each reference once.
  const fileReference = useMemo(
    () =>
      current && "path" in current && canOpenFile
        ? { path: current.path, serial: current.sequence, lines: current.lines }
        : undefined,
    [current, canOpenFile],
  );
  const linkRequest = current && "url" in current && canPreview ? current : undefined;

  useEffect(() => {
    if (!filesOpen || (target && (target.scope !== scope || ("path" in target && !canOpenFile))))
      setTarget(undefined);
  }, [filesOpen, target, scope, canOpenFile]);

  function openWeb(url: URL, activation: TranscriptLinkActivation): boolean {
    if (platform.kind === "desktop") {
      if (!platform.desktop || !platform.preview.browserLinkAction) return false;
      if (platform.preview.browserLinkAction(activation) === "external" || !canPreview) {
        void platform.desktop.openExternal(url.href).catch(() => {
          platform.notifications.error(livePreviewCopy(locale).linkUnavailable);
        });
        return true;
      }
    } else if (!isTranscriptLoopback(url)) {
      return false;
    }
    if (!canPreview || !setFilesOpen) {
      const copy = livePreviewCopy(locale, "web");
      const unavailable = () => platform.notifications.error(copy.linkUnavailable);
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(url.href)
          .then(
            () => platform.notifications.error(`${copy.linkUnavailable} · ${copy.addressCopied}`),
            unavailable,
          );
      } else unavailable();
      return true;
    }
    setTarget({ scope, url: url.href, sequence: ++sequence.current });
    setFilesOpen(true);
    return true;
  }
  const openFile = useCallback<OpenTranscriptFile>(
    (path, lines) => {
      setTarget({ scope, path, lines, sequence: ++sequence.current });
      setFilesOpen?.(true);
    },
    [scope, setFilesOpen],
  );
  return {
    openFile: canOpenFile && setFilesOpen ? openFile : undefined,
    openWeb,
    canPreviewWeb: canPreview,
    fileReference,
    linkRequest,
  };
}
