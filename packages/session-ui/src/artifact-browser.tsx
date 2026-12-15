import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type JSXElementConstructor,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  ChevronRight,
  File,
  FileText,
  Folder,
  FolderOpen,
  Image,
  X,
} from "lucide-react";
import {
  ApiError,
  type Access,
  type ArtifactEntry,
  type ConversationEventPage,
  type ConversationSessionSummary,
  type Live,
  type WebClient,
  type ArtifactListing,
  type ArtifactTicket,
  type WorkspaceDiff,
} from "@agentkib/web-client";
import type { FileReferenceLines } from "@agentkib/conversation-state";
import { ArtifactPreview } from "./artifact-viewers";
import type { Dialog } from "@base-ui/react/dialog";
import type { Select as SelectPrimitive } from "@base-ui/react/select";
import type { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { artifactCopy } from "./artifact-copy";
import { LoadingSkeleton } from "./loading-feedback";
import { ArtifactPanel, useArtifactPanelOpen, type ArtifactPanelProps } from "./artifact-panel";
import type { TranscriptPreviewRequest } from "./transcript-file-links";
import type { InteractionLocale } from "./interaction-model";
import { useSessionPlatform } from "./session-platform";
import type { SessionSurface } from "./session-surface-copy";

interface ArtifactBrowserUI {
  Button: JSXElementConstructor<
    ComponentProps<"button"> & { variant?: "ghost" | "outline"; size?: "icon" | "content" }
  >;
  Input: ComponentType<ComponentProps<"input">>;
  Select: typeof SelectPrimitive.Root;
  SelectContent: ComponentType<
    SelectPrimitive.Popup.Props & {
      alignItemWithTrigger?: boolean;
    }
  >;
  SelectItem: ComponentType<SelectPrimitive.Item.Props>;
  SelectTrigger: ComponentType<SelectPrimitive.Trigger.Props>;
  SelectValue: ComponentType<SelectPrimitive.Value.Props>;
  Tabs: ComponentType<TabsPrimitive.Root.Props>;
  TabsContent: ComponentType<TabsPrimitive.Panel.Props>;
  TabsList: ComponentType<TabsPrimitive.List.Props & { variant?: "line" }>;
  TabsTrigger: ComponentType<TabsPrimitive.Tab.Props>;
  SheetClose: typeof Dialog.Close;
  SheetTitle: typeof Dialog.Title;
  ArtifactPanel: ComponentType<ArtifactPanelProps>;
}

export function readSessionArtifacts(
  client: WebClient,
  workspaceId: string,
  sessionId: string,
  signal: AbortSignal,
  cursor?: string,
) {
  const query = new URLSearchParams({ workspaceId, sessionId });
  if (cursor) query.set("cursor", cursor);
  return client.request<{ artifacts: ArtifactEntry[]; next_cursor?: string }>(
    `artifacts?${query}`,
    undefined,
    signal,
  );
}

export interface ArtifactBrowserControls {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  showTrigger?: boolean;
  alternate?: { labelledBy: string; onClose: () => void; onExit?: () => void; content: ReactNode };
  previewOnly?: ArtifactEntry;
  reference?: { serial: number; path: string; lines?: FileReferenceLines };
  linkRequest?: TranscriptPreviewRequest;
}

export type SessionArtifactBrowserProps = ArtifactBrowserControls & {
  session: ComponentProps<typeof ArtifactBrowser>["session"] & {
    locale: InteractionLocale;
    origin?: string;
    page?: ConversationEventPage;
    live?: Live;
  };
};

export function SessionArtifactBrowser({ session, ...controls }: SessionArtifactBrowserProps) {
  const { components, kind, preview, desktop, notifications } = useSessionPlatform();
  const { access, client, locale, page, live } = session;
  const scope = JSON.stringify([
    session.origin,
    access?.status,
    access?.bootId,
    access?.device?.id,
    access?.historySearchScope,
    access?.accountLogin?.bound,
    access?.accountLogin?.accountId,
  ]);
  return (
    <ArtifactBrowser
      key={scope}
      {...controls}
      session={session}
      surface={kind}
      components={{ ...components, ArtifactPanel }}
      nativeFileAction={
        desktop?.artifactAction && !session.origin
          ? (action, entry) => {
              const target = { sessionId: session.selected, artifactId: entry.id };
              const request =
                action === "open"
                  ? { ...target, action, revision: entry.revision }
                  : { ...target, action };
              void desktop
                .artifactAction?.(request)
                .catch(() => notifications.error(artifactCopy(locale, kind).unavailable));
            }
          : undefined
      }
      isMacOS={desktop?.isMacOS}
      livePreview={
        preview.canOpen(access) ? (
          <preview.Panel
            client={client}
            locale={locale}
            page={page}
            live={live}
            linkRequest={controls.linkRequest}
            onClose={() => controls.onOpenChange?.(false)}
          />
        ) : undefined
      }
    />
  );
}

type Root = { id: string; name: string };
const VIEWS = ["artifacts", "files", "diff", "preview"] as const;

function formatFileSize(size: number, locale: string) {
  const units = ["B", "KB", "MB", "GB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(size)} ${units[unit]}`;
}

export function ArtifactBrowser({
  open: controlledOpen,
  onOpenChange,
  showTrigger = true,
  alternate,
  previewOnly,
  reference,
  linkRequest,
  session,
  surface,
  components,
  livePreview,
  nativeFileAction,
  isMacOS,
}: ArtifactBrowserControls & {
  session: {
    client: WebClient;
    access?: Access | null;
    current?: ConversationSessionSummary;
    selected: string;
    locale: Parameters<typeof artifactCopy>[0];
    embedded?: boolean;
  };
  surface: SessionSurface;
  components: ArtifactBrowserUI;
  livePreview?: ReactNode;
  nativeFileAction?: (action: "open" | "reveal", entry: ArtifactEntry) => void;
  isMacOS?: boolean;
}) {
  const { client, access, current, selected, locale, embedded } = session;
  const {
    ArtifactPanel,
    Button,
    Input,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    SheetClose,
    SheetTitle,
  } = components;
  const copy = artifactCopy(locale, surface);
  const titleId = useId();
  const panelOpen = useArtifactPanelOpen();
  const previewExiting = !!previewOnly && !panelOpen;
  const [localOpen, setLocalOpen] = useState(false);
  const filesAllowed = Boolean(access?.device?.files);
  const open = (controlledOpen ?? localOpen) && filesAllowed;
  // Back changes content in place if the authorized file view still needs the column.
  const displayedAlternate = open && alternate?.onExit ? undefined : alternate;
  const setOpen = useCallback(
    (value: boolean) => {
      setLocalOpen(value);
      onOpenChange?.(value);
    },
    [onOpenChange],
  );
  const [resolvedRoots, setRoots] = useState<Root[]>();
  const roots = resolvedRoots ?? [];
  const [browsedWorkspaceId, setWorkspaceId] = useState("");
  // Keep the column mounted across links, including a reversal during exit. A new
  // reference must resolve its own directory before it can issue a file request.
  const serial = reference?.serial;
  const [browserSerial, setBrowserSerial] = useState(serial);
  const changingFile = open && serial !== browserSerial;
  const workspaceId = previewOnly
    ? (current?.workspace_id ?? "")
    : changingFile
      ? ""
      : browsedWorkspaceId;
  const previewAllowed = livePreview != null;
  const views = previewAllowed ? VIEWS : VIEWS.filter((view) => view !== "preview");
  const [selectedTab, setTab] = useState<(typeof VIEWS)[number]>(
    linkRequest ? "preview" : "artifacts",
  );
  const linkSequence = linkRequest?.sequence;
  useEffect(() => {
    if (linkSequence !== undefined) setTab("preview");
  }, [linkSequence]);
  const tab = selectedTab === "preview" && !previewAllowed ? "artifacts" : selectedTab;
  const fileView = tab === "artifacts" || tab === "files";
  const [listing, setListing] = useState<ArtifactListing>();
  const [artifacts, setArtifacts] = useState<ArtifactEntry[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [entry, setEntry] = useState<ArtifactEntry>();
  const [ticket, setTicket] = useState<ArtifactTicket>();
  const [download, setDownload] = useState<ArtifactTicket>();
  const [textPreview, setTextPreview] = useState<{ text: string; lines?: FileReferenceLines }>();
  const [diff, setDiff] = useState<WorkspaceDiff | null>();
  const [kind, setKind] = useState("worktree");
  const [oid, setOid] = useState("");
  const [error, setError] = useState<{ text: string; retry?: () => void }>();
  const [rootsRevision, setRootsRevision] = useState(0);
  const [loadingContent, setLoading] = useState(false);
  const loading = loadingContent || (!previewOnly && !resolvedRoots && !error);
  const generation = useRef(0);
  const media = useRef<HTMLMediaElement | null>(null);
  const playback = useRef({ time: 0, playing: false });
  const requests = useRef<AbortController | undefined>(undefined);
  const openedReference = useRef(false);
  const message = useCallback(
    (e: unknown) => (e instanceof ApiError && e.status === 403 ? copy.denied : copy.loadError),
    [copy],
  );
  const stopMedia = useCallback(() => {
    const player = media.current;
    if (player) {
      player.pause();
      player.removeAttribute("src");
      player.load();
    }
  }, []);
  const setMedia = useCallback(
    (node: HTMLMediaElement | null) => {
      if (media.current && media.current !== node) stopMedia();
      media.current = node;
    },
    [stopMedia],
  );
  const resetPreview = useCallback(() => {
    stopMedia();
    setEntry(undefined);
    setTicket(undefined);
    setDownload(undefined);
    setTextPreview(undefined);
    playback.current = { time: 0, playing: false };
  }, [stopMedia]);
  useLayoutEffect(() => {
    if (!changingFile) return;
    setBrowserSerial(serial);
    openedReference.current = false;
    resetPreview();
    setRoots(undefined);
    setWorkspaceId("");
    setTab(linkSequence !== undefined ? "preview" : "artifacts");
    setKind("worktree");
    setOid("");
    setError(undefined);
    setLoading(false);
  }, [changingFile, serial, linkSequence, resetPreview]);
  useEffect(() => () => stopMedia(), [stopMedia]);
  useEffect(() => {
    if (!access?.device?.files) setOpen(false);
  }, [access?.device?.files, setOpen]);
  useEffect(() => {
    if (!open) {
      generation.current++;
      requests.current?.abort();
      resetPreview();
      return;
    }
    if (previewOnly) return;
    const abort = new AbortController();
    setError(undefined);
    void client
      .request<{ workspaces: Root[] }>("files/workspaces", undefined, abort.signal)
      .then((result) => {
        if (abort.signal.aborted) return;
        setRoots(result.workspaces);
        const sessionWorkspace = result.workspaces.find((w) => w.id === current?.workspace_id);
        if (reference && !sessionWorkspace) {
          setError({ text: copy.unavailable });
          return;
        }
        setWorkspaceId(sessionWorkspace?.id ?? result.workspaces[0]?.id ?? "");
      })
      .catch((e) => {
        if (!abort.signal.aborted)
          setError({ text: message(e), retry: () => setRootsRevision((value) => value + 1) });
      });
    return () => abort.abort();
  }, [
    open,
    client,
    current?.workspace_id,
    resetPreview,
    message,
    rootsRevision,
    previewOnly,
    reference,
    locale,
  ]);
  const readPreview = useCallback(
    async (item: ArtifactEntry, signal: AbortSignal, g: number, lines?: FileReferenceLines) => {
      setEntry(item);
      if (item.previewKind === "text") {
        const query = new URLSearchParams({
          workspaceId,
          artifactId: item.id,
          revision: item.revision,
        });
        const result = await client.request<{ text: string }>(
          `files/text?${query}`,
          undefined,
          signal,
        );
        if (g === generation.current) setTextPreview({ text: result.text, lines });
      } else {
        const result = await client.request<ArtifactTicket>(
          "artifact-tickets",
          { workspaceId, artifactId: item.id },
          signal,
        );
        if (g === generation.current) setTicket(result);
      }
    },
    [client, workspaceId],
  );
  const load = useCallback(
    async (directoryId?: string, older?: string, target?: typeof reference): Promise<void> => {
      requests.current?.abort();
      const abort = new AbortController();
      requests.current = abort;
      const g = ++generation.current;
      setError(undefined);
      resetPreview();
      // The web preview reads nothing from the authorized directories.
      setLoading(tab !== "preview");
      if (tab === "preview") return;
      try {
        const query = new URLSearchParams({ workspaceId });
        if (tab === "files") {
          if (directoryId) query.set("directoryId", directoryId);
          const result = await client.request<ArtifactListing>(
            `files/list?${query}`,
            undefined,
            abort.signal,
          );
          if (g === generation.current) setListing(result);
        } else if (tab === "artifacts") {
          if (workspaceId !== current?.workspace_id) {
            setArtifacts([]);
            setCursor(undefined);
            return;
          }
          if (target) {
            query.set("sessionId", selected);
            query.set("reference", target.path);
            const { artifact } = await client.request<{ artifact: ArtifactEntry | null }>(
              `artifacts/resolve?${query}`,
              undefined,
              abort.signal,
            );
            if (g !== generation.current) return;
            if (artifact) await readPreview(artifact, abort.signal, g, target.lines);
            else setError({ text: copy.unavailable });
            if (g === generation.current) openedReference.current = true;
            return;
          }
          const result = await readSessionArtifacts(
            client,
            workspaceId,
            selected,
            abort.signal,
            older,
          );
          if (g === generation.current) {
            setArtifacts((old) =>
              older
                ? [...old, ...result.artifacts].filter(
                    (item, index, all) => all.findIndex((x) => x.id === item.id) === index,
                  )
                : result.artifacts,
            );
            setCursor(result.next_cursor);
          }
        } else {
          query.set("kind", kind);
          if (kind === "commit") {
            if (!/^[a-f0-9]{40,64}$/i.test(oid)) {
              setDiff(undefined);
              return;
            }
            query.set("oid", oid);
          }
          const result = await client.request<WorkspaceDiff | null>(
            `diff?${query}`,
            undefined,
            abort.signal,
          );
          if (g === generation.current) setDiff(result);
        }
      } catch (e) {
        if (g === generation.current && !abort.signal.aborted)
          setError({ text: message(e), retry: () => void load(directoryId, older, target) });
      } finally {
        if (g === generation.current) setLoading(false);
      }
    },
    [
      client,
      workspaceId,
      tab,
      current?.workspace_id,
      selected,
      kind,
      oid,
      resetPreview,
      message,
      readPreview,
      copy.unavailable,
    ],
  );
  useEffect(() => {
    setListing(undefined);
    setArtifacts([]);
    setDiff(undefined);
    setCursor(undefined);
    if (open && workspaceId && !previewOnly) {
      const target = tab === "artifacts" && !openedReference.current ? reference : undefined;
      void load(undefined, undefined, target);
    }
    return () => {
      generation.current++;
      requests.current?.abort();
    };
  }, [open, workspaceId, tab, kind, selected, current?.workspace_id, load, previewOnly, reference]);
  const preview = useCallback(
    async (item: ArtifactEntry) => {
      if (!open || previewExiting) return;
      if (item.kind === "directory") return load(item.id);
      requests.current?.abort();
      const abort = new AbortController();
      requests.current = abort;
      const g = ++generation.current;
      setLoading(true);
      setError(undefined);
      resetPreview();
      try {
        await readPreview(item, abort.signal, g);
      } catch (e) {
        if (g === generation.current && !abort.signal.aborted)
          setError({ text: message(e), retry: () => void preview(item) });
      } finally {
        if (g === generation.current) setLoading(false);
      }
    },
    [load, resetPreview, readPreview, message, open, previewExiting],
  );
  useLayoutEffect(() => {
    if (!previewExiting) return;
    // Keep the last rendered state, including a pending spinner.
    generation.current++;
    requests.current?.abort();
    media.current?.pause();
  }, [previewExiting]);
  useEffect(() => {
    if (open && workspaceId && previewOnly && !previewExiting) void preview(previewOnly);
  }, [open, workspaceId, previewOnly, previewExiting, preview]);
  // Renew only through the authenticated parent. The untrusted document never receives control credentials.
  useEffect(() => {
    if (!open || previewExiting || !ticket || !entry) return;
    const g = generation.current;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const expiry = setTimeout(
      () => {
        if (g !== generation.current || abort.signal.aborted) return;
        abort.abort();
        clearTimeout(timer);
        setTicket(undefined);
        setError({ text: copy.expired });
      },
      Math.max(0, ticket.expiresAt - Date.now()),
    );
    const renew = () => {
      if (g !== generation.current || abort.signal.aborted) return;
      void client
        .request<ArtifactTicket>(
          "artifact-tickets",
          { workspaceId, artifactId: entry.id },
          AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
        )
        .then((result) => {
          if (g !== generation.current || abort.signal.aborted) return;
          if (result.revision !== ticket.revision) {
            setTicket(undefined);
            setError({ text: copy.changed });
            return;
          }
          const player = media.current;
          if (player) playback.current = { time: player.currentTime, playing: !player.paused };
          setError(undefined);
          setTicket(result);
        })
        .catch((e) => {
          if (!abort.signal.aborted && g === generation.current) {
            if (e instanceof ApiError && [401, 403, 404, 409, 410].includes(e.status)) {
              setTicket(undefined);
              setError({ text: message(e) });
            } else if (Date.now() < ticket.expiresAt) {
              // A temporary renewal failure does not invalidate an unexpired URL.
              timer = setTimeout(renew, Math.min(2000, ticket.expiresAt - Date.now()));
            }
          }
        });
    };
    timer = setTimeout(renew, Math.max(1000, ticket.expiresAt - Date.now() - 30_000));
    return () => {
      clearTimeout(timer);
      clearTimeout(expiry);
      abort.abort();
    };
  }, [open, previewExiting, ticket, entry, workspaceId, client, copy, message]);
  async function downloadFile() {
    if (!open || previewExiting || !entry) return;
    const g = generation.current;
    try {
      const result = await client.request<ArtifactTicket>(
        "artifact-tickets",
        {
          workspaceId,
          artifactId: entry.id,
          download: true,
        },
        requests.current?.signal,
      );
      if (g === generation.current) {
        setDownload(result);
        setError(undefined);
      }
    } catch (e) {
      if (g === generation.current)
        setError({ text: message(e), retry: () => void downloadFile() });
    }
  }
  function restorePlayback() {
    const player = media.current;
    if (!player) return;
    player.currentTime = playback.current.time;
    if (playback.current.playing) void player.play().catch(() => {});
  }
  function backToList() {
    generation.current++;
    requests.current?.abort();
    resetPreview();
    setLoading(false);
    setError(undefined);
    if (reference && tab === "artifacts" && !artifacts.length) void load();
  }
  function previewContent(listBack: boolean) {
    if (!entry) return null;
    const fileAction = listBack && entry.kind === "file" ? nativeFileAction : undefined;
    return (
      <div className="min-w-0 space-y-3 [&_audio]:max-w-full">
        {listBack && (
          <Button
            variant="ghost"
            className="h-11 gap-2 px-2 text-xs text-muted-foreground sm:h-9"
            onClick={backToList}
          >
            <ArrowLeft size={16} />
            {copy.back}
          </Button>
        )}
        <div className="space-y-2 text-sm">
          {listBack && <strong className="block break-all">{entry.name}</strong>}
          <span className="block text-xs text-muted-foreground">
            {entry.mime} · {formatFileSize(entry.size, locale)}
          </span>
          {fileAction && /\.(png|jpe?g|webp|gif|pdf)$/i.test(entry.name) && (
            <Button
              className="min-h-11"
              variant="outline"
              disabled={loading}
              onClick={() => fileAction("open", entry)}
            >
              {copy.openDefault}
            </Button>
          )}
          {fileAction && (
            <Button
              className="min-h-11"
              variant="outline"
              onClick={() => fileAction("reveal", entry)}
            >
              {isMacOS ? copy.revealFinder : copy.revealFile}
            </Button>
          )}
          <Button
            className="min-h-11"
            variant="outline"
            disabled={loading}
            onClick={() => void downloadFile()}
          >
            {copy.prepareDownload}
          </Button>
          {download && (
            <a
              href={download.url}
              download
              target={embedded ? "_blank" : undefined}
              rel="noreferrer"
              className="inline-flex min-h-11 items-center px-3 underline"
            >
              {copy.download}
            </a>
          )}
        </div>
        <ArtifactPreview
          entry={entry}
          ticket={previewExiting && ticket?.kind === "html" ? undefined : ticket}
          {...textPreview}
          onMediaRef={setMedia}
          onLoadedMetadata={previewExiting ? undefined : restorePlayback}
          onMediaError={previewExiting ? undefined : () => setError({ text: copy.mediaError })}
          openLabel={copy.open}
        />
      </div>
    );
  }
  if (previewOnly) {
    if (!open) return null;
    return (
      <div className="min-h-0 space-y-3 overflow-y-auto p-3">
        {loading && !ticket && !textPreview && <LoadingSkeleton label={copy.loading} />}
        {error && (
          <div className="flex items-center gap-2">
            <p role="alert" className="break-words text-sm text-destructive-text">
              {error.text}
            </p>
            {error.retry && (
              <Button variant="outline" onClick={error.retry}>
                {copy.retry}
              </Button>
            )}
          </div>
        )}
        {previewContent(false)}
      </div>
    );
  }
  return (
    <>
      {showTrigger && filesAllowed && (
        <Button variant="ghost" className="min-h-11" onClick={() => setOpen(true)}>
          <FolderOpen size={16} />
          {copy.title}
        </Button>
      )}
      {/* Keep the closed panel mounted long enough to reset dock motion state.
          A permission change still discards any retained file view immediately. */}
      <ArtifactPanel
        key={filesAllowed ? "files" : "activity"}
        open={displayedAlternate ? !displayedAlternate.onExit : open}
        releaseOnClose={tab === "preview" || entry?.previewKind === "html"}
        alternate={displayedAlternate?.content}
        onAlternateExit={alternate?.onExit}
        labelledBy={displayedAlternate?.labelledBy ?? titleId}
        onClose={displayedAlternate?.onClose ?? (() => setOpen(false))}
      >
        <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5">
          <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <SheetTitle id={titleId} className="min-w-0 flex-1 truncate text-[13px] font-semibold">
            {copy.title}
          </SheetTitle>
          <SheetClose
            render={
              <Button
                variant="ghost"
                size="icon"
                className="size-8 shrink-0 rounded-md text-muted-foreground"
                aria-label={copy.close}
                title={copy.close}
              />
            }
          >
            <X className="size-4" aria-hidden="true" />
          </SheetClose>
        </header>
        <Tabs
          key={browserSerial}
          value={tab}
          onValueChange={(value) => setTab(value as typeof tab)}
          className="min-h-0 flex-1 gap-0"
        >
          <div className="shrink-0 border-b border-border/60 px-3 pt-2">
            <div className="flex min-w-0 items-center">
              <label className="flex min-w-0 flex-1 items-center gap-3">
                <span className="shrink-0 text-[11px] text-muted-foreground">{copy.directory}</span>
                <Select
                  items={roots.map((workspace) => ({
                    value: workspace.id,
                    label: workspace.name,
                  }))}
                  value={workspaceId || null}
                  onValueChange={(value) => value !== null && setWorkspaceId(value)}
                >
                  <SelectTrigger
                    aria-label={copy.directory}
                    className="min-w-0 flex-1 rounded-md border-border/70 bg-background px-2 text-xs shadow-none focus-visible:ring-2"
                  >
                    <SelectValue className="min-w-0 truncate" placeholder={copy.directory} />
                  </SelectTrigger>
                  <SelectContent alignItemWithTrigger={false}>
                    {roots.map((workspace) => (
                      <SelectItem key={workspace.id} value={workspace.id}>
                        {workspace.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            </div>
            {!roots.length && !loading && !error && (
              <p className="pt-2 text-xs text-muted-foreground">{copy.authorize}</p>
            )}
            <TabsList
              variant="line"
              className={`mt-2 grid h-9 w-full gap-0 p-0 ${views.length === 4 ? "grid-cols-4" : "grid-cols-3"}`}
              aria-label={copy.views}
            >
              {views.map((value) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  title={copy[value]}
                  className="h-9 min-w-0 px-1 text-xs after:bg-primary group-data-horizontal/tabs:after:inset-x-3 group-data-horizontal/tabs:after:bottom-0 group-data-horizontal/tabs:after:h-px group-data-[variant=line]/tabs-list:focus-visible:bg-accent"
                >
                  <span className="min-w-0 truncate">{copy[value]}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <TabsContent
            value={tab}
            className={
              tab === "preview"
                ? "flex min-h-0 flex-1 flex-col"
                : "min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
            }
          >
            {tab === "preview" && open && livePreview}
            {tab === "diff" && (
              <>
                <div className="flex items-center gap-2">
                  <Select
                    items={[
                      { value: "worktree", label: copy.worktree },
                      { value: "staged", label: copy.staged },
                      { value: "commit", label: copy.commit },
                    ]}
                    value={kind}
                    onValueChange={(value) => value !== null && setKind(value)}
                  >
                    <SelectTrigger
                      aria-label={copy.diffKind}
                      className="h-11 w-full bg-background text-sm sm:h-9"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectItem value="worktree">{copy.worktree}</SelectItem>
                      <SelectItem value="staged">{copy.staged}</SelectItem>
                      <SelectItem value="commit">{copy.commit}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {kind === "commit" && (
                  <label className="block space-y-2 text-sm">
                    {copy.commitSha}
                    <Input
                      className="block h-11 w-full rounded-lg border bg-background px-3 text-sm sm:h-9"
                      value={oid}
                      onChange={(e) => setOid(e.target.value)}
                    />
                    <Button
                      className="min-h-11"
                      disabled={loading || !oid}
                      onClick={() => void load()}
                    >
                      {copy.view}
                    </Button>
                  </label>
                )}
                {diff && (
                  <>
                    {(diff.binary || diff.submodule || diff.encoding_lossy || diff.truncated) && (
                      <p className="text-sm">{copy.partial}</p>
                    )}
                    <pre className="max-h-[60dvh] max-w-full overflow-auto rounded border p-3 text-xs">
                      {diff.patch || copy.noChanges}
                    </pre>
                  </>
                )}
                {diff === null && <p className="text-sm">{copy.noDiff}</p>}
              </>
            )}
            {error && tab !== "preview" && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="break-words text-sm text-destructive-text">
                  {error.text}
                </p>
                {error.retry && (
                  <Button variant="outline" size="content" disabled={loading} onClick={error.retry}>
                    {copy.retry}
                  </Button>
                )}
              </div>
            )}
            {loading &&
              tab !== "preview" &&
              (entry
                ? !ticket
                : tab === "diff"
                  ? !diff
                  : tab === "files"
                    ? !listing
                    : !artifacts.length) && (
                <LoadingSkeleton
                  label={copy.loading}
                  layout={entry || tab === "diff" ? "code" : "list"}
                />
              )}
            {fileView && !entry && (
              <div className="min-w-0 space-y-3">
                {tab === "files" && listing?.parentId && (
                  <Button
                    className="h-11 gap-2 px-2 text-xs text-muted-foreground sm:h-9"
                    variant="ghost"
                    disabled={loading}
                    onClick={() => void load(listing.parentId)}
                  >
                    <ArrowLeft className="size-3.5" aria-hidden="true" />
                    {copy.parent}
                  </Button>
                )}
                <ul className="min-w-0 divide-y divide-border/60">
                  {(tab === "files" ? (listing?.entries ?? []) : artifacts).map((item) => {
                    const Icon =
                      item.kind === "directory"
                        ? Folder
                        : item.previewKind === "image"
                          ? Image
                          : item.previewKind === "text"
                            ? FileText
                            : File;
                    return (
                      <li key={item.id} className="min-w-0">
                        <Button
                          variant="ghost"
                          size="content"
                          disabled={loading}
                          className="group flex min-h-14 w-full min-w-0 items-center justify-start gap-3 rounded-lg px-2 py-2.5 text-left font-normal hover:bg-muted/60"
                          aria-label={item.name}
                          title={item.name}
                          onClick={() => void preview(item)}
                        >
                          <Icon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                          {item.kind === "file" && (
                            <span
                              className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
                              aria-hidden="true"
                            >
                              {formatFileSize(item.size, locale)}
                            </span>
                          )}
                          <ChevronRight
                            className="size-3.5 shrink-0 text-muted-foreground/50 group-hover:text-foreground"
                            aria-hidden="true"
                          />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
                {!error &&
                  !loading &&
                  !(tab === "files" ? listing?.entries.length : artifacts.length) && (
                    <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center text-muted-foreground">
                      <FolderOpen className="size-5" aria-hidden="true" />
                      <p className="text-xs">{copy.empty}</p>
                    </div>
                  )}
                {tab === "artifacts" && cursor && (
                  <div className="space-y-2 border-t pt-3">
                    <p className="text-xs leading-5 text-muted-foreground">{copy.earlierHint}</p>
                    <Button
                      className="min-h-11 w-full gap-2 rounded-lg text-xs sm:min-h-9"
                      variant="ghost"
                      disabled={loading}
                      onClick={() => void load(undefined, cursor)}
                    >
                      {copy.earlier}
                    </Button>
                  </div>
                )}
              </div>
            )}
            {fileView && previewContent(true)}
          </TabsContent>
        </Tabs>
      </ArtifactPanel>
    </>
  );
}
