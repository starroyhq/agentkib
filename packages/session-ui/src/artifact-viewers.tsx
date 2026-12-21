import {
  createElement,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentType,
  type RefObject,
} from "react";
import type { FileReferenceLines } from "@agentkib/conversation-state";
import type { ArtifactEntry, ArtifactPreviewKind, ArtifactTicket } from "@agentkib/web-client";
import type { InteractionLocale } from "./interaction-model";
import { SafeMarkdown } from "./safe-markdown";
import "./artifact-panel.css";

export function isMarkdownFileName(name?: string): boolean {
  return /\.(?:md|markdown|mdown)$/i.test(name ?? "");
}

export function hasValidLineRange(text: string | undefined, lines?: FileReferenceLines): boolean {
  if (text === undefined || !lines) return false;
  const rows = text.split("\n");
  const lineCount = !text || text.endsWith("\n") ? rows.length - 1 : rows.length;
  return lines.start >= 1 && lines.start <= lineCount;
}

export interface ArtifactViewerProps {
  entry?: ArtifactEntry;
  ticket?: ArtifactTicket;
  text?: string;
  lines?: FileReferenceLines;
  locale?: InteractionLocale;
  markdownView?: "preview" | "source";
  scrollContainer?: RefObject<HTMLElement | null>;
  onMediaRef?: (node: HTMLMediaElement | null) => void;
  onLoadedMetadata?: () => void;
  onMediaError?: () => void;
  openLabel?: string;
  emptyText?: string;
}
export type ArtifactViewer = {
  id: string;
  component: ComponentType<ArtifactViewerProps>;
} & (
  | { kind: ArtifactPreviewKind; matchesMime?: never }
  | { kind?: never; matchesMime: (mime: string) => boolean }
);
export interface ArtifactViewerRegistry {
  register(viewer: ArtifactViewer): () => void;
  resolve(kind: ArtifactPreviewKind, mime: string): ComponentType<ArtifactViewerProps>;
}

const Download: ComponentType<ArtifactViewerProps> = ({ ticket, openLabel = "打开 / 下载" }) =>
  ticket ? (
    <a href={ticket.url} target="_blank" rel="noreferrer" className="underline">
      {openLabel}
    </a>
  ) : null;
function TextPreview({
  entry,
  text,
  lines,
  locale,
  markdownView,
  scrollContainer,
  emptyText,
}: ArtifactViewerProps) {
  const scroller = useRef<HTMLPreElement>(null);
  const marker = useRef<HTMLElement>(null);
  const range = useMemo(() => {
    if (text === undefined || !lines) return;
    const rows = text.split("\n");
    const lineCount = !text || text.endsWith("\n") ? rows.length - 1 : rows.length;
    if (!hasValidLineRange(text, lines)) return;
    const end = Math.min(lines.end, lineCount);
    return {
      before: lines.start > 1 ? rows.slice(0, lines.start - 1).join("\n") + "\n" : "",
      selected: rows.slice(lines.start - 1, end).join("\n"),
      after: rows.length > end ? "\n" + rows.slice(end).join("\n") : "",
    };
  }, [text, lines]);
  const showRenderedMarkdown =
    isMarkdownFileName(entry?.name) && (markdownView ? markdownView === "preview" : !range);
  useLayoutEffect(() => {
    if (showRenderedMarkdown) return;
    const view = scrollContainer?.current ?? scroller.current;
    const target = marker.current;
    if (view && target) {
      view.scrollTop +=
        target.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientTop;
    }
  }, [range, scrollContainer, showRenderedMarkdown]);
  if (text === undefined) return null;
  if (!text.trim() && emptyText)
    return <p className="text-sm text-muted-foreground">{emptyText}</p>;
  if (showRenderedMarkdown) {
    return (
      <div className="agentkib-artifact-markdown aui-markdown min-w-0 max-w-full">
        <SafeMarkdown text={text} locale={locale} />
      </div>
    );
  }
  return (
    <pre
      ref={scroller}
      className="min-w-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg border border-border/70 bg-muted/30 p-3 font-mono text-xs leading-relaxed"
    >
      {range ? (
        <>
          {range.before}
          <mark ref={marker} className="bg-accent text-accent-foreground">
            {range.selected}
          </mark>
          {range.after}
        </>
      ) : (
        text
      )}
    </pre>
  );
}

const builtins: Record<ArtifactPreviewKind, ComponentType<ArtifactViewerProps>> = {
  text: TextPreview,
  image: ({ entry, ticket }) =>
    ticket ? (
      <img
        src={ticket.url}
        alt={entry?.name ?? ""}
        className="h-auto max-w-full object-contain"
        referrerPolicy="no-referrer"
      />
    ) : null,
  html: ({ entry, ticket }) =>
    ticket ? (
      <iframe
        title={entry?.name ?? "HTML"}
        src={ticket.url}
        data-artifact-html-preview=""
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="min-h-[400px] h-full w-full flex-1 rounded border"
      />
    ) : null,
  video: ({ ticket, onMediaRef, onLoadedMetadata, onMediaError }) =>
    ticket ? (
      <video
        ref={onMediaRef}
        src={ticket.url}
        controls
        playsInline
        preload="metadata"
        onLoadedMetadata={onLoadedMetadata}
        onError={onMediaError}
        className="w-full max-w-full"
      />
    ) : null,
  audio: ({ ticket, onMediaRef, onLoadedMetadata, onMediaError }) =>
    ticket ? (
      <audio
        ref={onMediaRef}
        src={ticket.url}
        controls
        preload="metadata"
        onLoadedMetadata={onLoadedMetadata}
        onError={onMediaError}
        className="max-w-full"
      />
    ) : null,
  pdf: Download,
  download: Download,
};

/** Register only trusted, bundled frontend components before rendering a preview.
 * Artifact bytes/metadata are never evaluated or used as an import/module URL.
 * Extensions match in registration order, followed by the built-in fallback.
 */
export function createArtifactViewerRegistry(
  extensions: readonly ArtifactViewer[] = [],
): ArtifactViewerRegistry {
  const viewers = new Map<string, ArtifactViewer>();
  const registry: ArtifactViewerRegistry = {
    register(viewer) {
      if (!viewer.id || viewers.has(viewer.id)) throw new Error("duplicate_artifact_viewer");
      const registered = { ...viewer };
      viewers.set(viewer.id, registered);
      return () => {
        if (viewers.get(viewer.id) === registered) viewers.delete(viewer.id);
      };
    },
    resolve(kind, mime) {
      for (const viewer of viewers.values()) {
        if (viewer.kind === kind || viewer.matchesMime?.(mime)) return viewer.component;
      }
      return builtins[kind] ?? Download;
    },
  };
  for (const viewer of extensions) registry.register(viewer);
  return registry;
}
export const artifactViewers = createArtifactViewerRegistry();

export function ArtifactPreview({
  registry = artifactViewers,
  ...props
}: ArtifactViewerProps & { registry?: ArtifactViewerRegistry }) {
  if (!props.entry || props.entry.kind !== "file") return null;
  const kind = props.ticket?.kind ?? props.entry.previewKind;
  return createElement(
    registry.resolve(kind, props.entry.mime.split(";")[0].trim().toLowerCase()),
    props,
  );
}
