import {
  ArrowLeft,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  MoreHorizontal,
} from "lucide-react";
import type { ArtifactEntry, ArtifactTicket } from "@agentkib/web-client";
import type { artifactCopy } from "./artifact-copy";
import { isMarkdownFileName } from "./artifact-viewers";
import { useSessionPlatform } from "./session-platform";
import type { SessionSurface } from "./session-surface-copy";

export interface ArtifactFileHeaderProps {
  entry: ArtifactEntry;
  copy: ReturnType<typeof artifactCopy>;
  surface: SessionSurface;
  formattedSize: string;
  listBack: boolean;
  loading: boolean;
  embedded?: boolean;
  /** Verified relative path segments walked inside the authorized file tree; never inferred. */
  pathSegments?: readonly string[];
  text?: string;
  markdownView: "preview" | "source";
  onMarkdownViewChange: (view: "preview" | "source") => void;
  onBack: () => void;
  canOpenNative: boolean;
  canRevealNative: boolean;
  isMacOS?: boolean;
  onOpenNative: () => void;
  onRevealNative: () => void;
  download?: ArtifactTicket;
  onRequestDownload: () => void;
}

export function ArtifactFileHeader({
  entry,
  copy,
  surface,
  formattedSize,
  listBack,
  loading,
  embedded,
  pathSegments,
  text,
  markdownView,
  onMarkdownViewChange,
  onBack,
  canOpenNative,
  canRevealNative,
  isMacOS,
  onOpenNative,
  onRevealNative,
  download,
  onRequestDownload,
}: ArtifactFileHeaderProps) {
  const { components, notifications } = useSessionPlatform();
  const {
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  } = components;
  const isMarkdown = entry.previewKind === "text" && isMarkdownFileName(entry.name);
  const hasText = text !== undefined;
  const verifiedRelativePath = pathSegments?.length ? pathSegments.join("/") : undefined;
  const parentPrefix =
    pathSegments && pathSegments.length > 1 ? `${pathSegments.slice(0, -1).join(" / ")} / ` : "";
  const leafName = pathSegments?.at(-1) ?? entry.name;
  const revealLabel = isMacOS ? copy.revealFinder : copy.revealFile;
  const canDownloadWeb = surface === "web";
  const hasMenuActions = Boolean(verifiedRelativePath || hasText || canDownloadWeb);

  const metaParts = [formattedSize];
  if (hasText) {
    metaParts.push("UTF-8");
    if (isMarkdown) metaParts.push(copy.markdownFormat);
  }

  async function copyValue(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      notifications.success(copy.copied);
    } catch {
      notifications.error(copy.copyFailed);
    }
  }

  return (
    <>
      <div
        data-artifact-file-header=""
        data-artifact-subbar=""
        className="flex h-[38px] shrink-0 items-center gap-1.5 border-b border-border/70 px-2.5"
      >
        {listBack && (
          <Button
            variant="ghost"
            size="icon"
            className="size-6 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
            aria-label={copy.back}
            title={copy.back}
            onClick={onBack}
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
          </Button>
        )}
        <div
          className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
          title={verifiedRelativePath ?? entry.name}
        >
          {parentPrefix && <span>{parentPrefix}</span>}
          <span className="font-semibold text-foreground">{leafName}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isMarkdown && hasText && (
            <Button
              variant={markdownView === "source" ? "outline" : "ghost"}
              size={markdownView === "source" ? "content" : "icon"}
              className={
                markdownView === "source"
                  ? "h-[26px] gap-1 rounded-md px-2 text-xs font-medium"
                  : "size-[26px] rounded-md text-muted-foreground hover:text-foreground"
              }
              aria-label={markdownView === "source" ? copy.viewPreview : copy.viewSource}
              title={markdownView === "source" ? copy.viewPreview : copy.viewSource}
              onClick={() => onMarkdownViewChange(markdownView === "source" ? "preview" : "source")}
            >
              {markdownView === "source" ? (
                <>
                  <Eye className="size-3.5" aria-hidden="true" />
                  <span>{copy.viewPreview}</span>
                </>
              ) : (
                <Code2 className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          )}
          {canOpenNative && (
            <Button
              variant="outline"
              size="content"
              className="h-[26px] gap-1 rounded-md px-2 text-xs font-medium"
              disabled={loading}
              title={copy.openDefault}
              onClick={onOpenNative}
            >
              <ExternalLink className="size-3" aria-hidden="true" />
              <span>{copy.openAction}</span>
            </Button>
          )}
          {canRevealNative && (
            <Button
              variant="ghost"
              size="icon"
              className="size-[26px] rounded-md text-muted-foreground hover:text-foreground"
              aria-label={revealLabel}
              title={revealLabel}
              onClick={onRevealNative}
            >
              <Folder className="size-3.5" aria-hidden="true" />
            </Button>
          )}
          {hasMenuActions && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-[26px] rounded-md text-muted-foreground hover:text-foreground"
                    aria-label={copy.moreActions}
                    title={copy.moreActions}
                  />
                }
              >
                <MoreHorizontal className="size-3.5" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                data-solid-action-menu=""
                align="end"
                sideOffset={4}
                className="min-w-44 bg-popover text-popover-foreground"
              >
                {verifiedRelativePath && (
                  <DropdownMenuItem onClick={() => void copyValue(verifiedRelativePath)}>
                    <Copy className="size-3.5" aria-hidden="true" />
                    <span>{copy.copyRelativePath}</span>
                  </DropdownMenuItem>
                )}
                {hasText && (
                  <DropdownMenuItem onClick={() => void copyValue(text)}>
                    <FileText className="size-3.5" aria-hidden="true" />
                    <span>{copy.copyContent}</span>
                  </DropdownMenuItem>
                )}
                {canDownloadWeb && (
                  <DropdownMenuItem disabled={loading} onClick={onRequestDownload}>
                    <Download className="size-3.5" aria-hidden="true" />
                    <span>{copy.downloadFile}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <div className="px-2 py-1 font-mono text-[11px] text-muted-foreground">
                  {metaParts.join(" · ")}
                </div>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      {canDownloadWeb && download && (
        <div
          data-artifact-subbar=""
          className="flex shrink-0 items-center justify-end gap-2 border-b border-border/70 px-3 py-1.5"
        >
          <a
            href={download.url}
            download
            target={embedded ? "_blank" : undefined}
            rel="noreferrer"
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground underline underline-offset-2 hover:bg-muted"
          >
            <Download className="size-3.5" aria-hidden="true" />
            {copy.download}
          </a>
        </div>
      )}
    </>
  );
}
