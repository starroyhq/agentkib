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
  Maximize2,
  Minimize2,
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
import { ArtifactPreview, hasValidLineRange } from "./artifact-viewers";
import { ArtifactFileHeader } from "./artifact-file-header";
import type { Dialog } from "@base-ui/react/dialog";
import type { Select as SelectPrimitive } from "@base-ui/react/select";
import type { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { ArtifactDiff } from "./artifact-diff";
import { artifactCopy } from "./artifact-copy";
import { LoadingSkeleton } from "./loading-feedback";
import {
  ArtifactPanel,
  useArtifactPanelLayout,
  useArtifactPanelOpen,
  type ArtifactPanelProps,
} from "./artifact-panel";
import type { TranscriptPreviewRequest } from "./transcript-file-links";
import type { InteractionLocale } from "./interaction-model";
import { useSessionPlatform } from "./session-platform";
import type { SessionSurface } from "./session-surface-copy";
import "./artifact-panel.css";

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
      liquidGlassActive={Boolean(desktop?.liquidGlassActive)}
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

const DROPLET_OFFSET_PX = 34;
const DROPLET_DURATION_MS = 260;

function shouldAnimateLiquidDroplet(liquidGlassActive: boolean): boolean {
  if (!liquidGlassActive || typeof window === "undefined") return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return false;
  if (window.matchMedia?.("(prefers-contrast: more)")?.matches) return false;
  return true;
}

function ModeBarControls({
  copy,
  liquidGlassActive = false,
  Button,
  SheetClose,
}: {
  copy: ReturnType<typeof artifactCopy>;
  liquidGlassActive?: boolean;
  Button: ArtifactBrowserUI["Button"];
  SheetClose: ArtifactBrowserUI["SheetClose"];
}) {
  const { canWiden, widened, toggleWiden } = useArtifactPanelLayout();
  const panelOpen = useArtifactPanelOpen();
  const rawFilterId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const filterId = `ak-droplet-${rawFilterId}`;
  const widenLabel = widened ? copy.restoreWidth : copy.widen;

  const [morphState, setMorphState] = useState<{
    active: boolean;
    collapsed: boolean;
  }>(() =>
    canWiden && panelOpen && shouldAnimateLiquidDroplet(liquidGlassActive)
      ? { active: true, collapsed: true }
      : { active: false, collapsed: !panelOpen },
  );
  const prevOpenRef = useRef(panelOpen);

  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = panelOpen;
    if (!canWiden || !shouldAnimateLiquidDroplet(liquidGlassActive)) {
      setMorphState({ active: false, collapsed: !panelOpen });
      return;
    }

    let frameId: number | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    if (panelOpen && (!wasOpen || morphState.collapsed)) {
      setMorphState({ active: true, collapsed: true });
      frameId = requestAnimationFrame(() => {
        setMorphState({ active: true, collapsed: false });
      });
      timerId = setTimeout(() => {
        setMorphState({ active: false, collapsed: false });
      }, DROPLET_DURATION_MS + 30);
    } else if (!panelOpen && wasOpen) {
      setMorphState({ active: true, collapsed: false });
      frameId = requestAnimationFrame(() => {
        setMorphState({ active: true, collapsed: true });
      });
      timerId = setTimeout(() => {
        setMorphState({ active: false, collapsed: true });
      }, DROPLET_DURATION_MS + 30);
    }

    return () => {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      if (timerId !== undefined) clearTimeout(timerId);
    };
  }, [canWiden, liquidGlassActive, panelOpen]);

  const filterActive = canWiden && morphState.active;
  const collapsed = canWiden && morphState.active && morphState.collapsed;
  const travelTransform = collapsed
    ? `translateX(${DROPLET_OFFSET_PX}px) scale(0.76)`
    : "translateX(0px) scale(1)";

  return (
    <div
      data-artifact-mode-controls=""
      data-droplet-morphing={filterActive ? "true" : undefined}
      className="relative flex shrink-0 items-center gap-1.5"
    >
      {filterActive && (
        <>
          <svg
            aria-hidden="true"
            width="0"
            height="0"
            className="pointer-events-none absolute size-0 overflow-hidden"
          >
            <defs>
              <filter id={filterId} x="-35%" y="-35%" width="170%" height="170%">
                <feGaussianBlur in="SourceAlpha" stdDeviation="3.4" result="blur" />
                <feColorMatrix
                  in="blur"
                  type="matrix"
                  values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 19 -8"
                  result="hull"
                />
                <feMorphology in="hull" operator="erode" radius="1" result="core" />
                <feFlood style={{ floodColor: "var(--border)" }} result="borderColor" />
                <feComposite in="borderColor" in2="hull" operator="in" result="borderRing" />
                <feFlood style={{ floodColor: "var(--card)" }} result="fillColor" />
                <feComposite in="fillColor" in2="core" operator="in" result="fillBody" />
                <feMerge>
                  <feMergeNode in="borderRing" />
                  <feMergeNode in="fillBody" />
                </feMerge>
              </filter>
            </defs>
          </svg>
          <div
            aria-hidden="true"
            data-droplet-backing=""
            className="pointer-events-none absolute inset-0 flex items-center justify-end gap-1.5"
            style={{ filter: `url(#${filterId})` }}
          >
            <span
              className="artifact-droplet-disc block size-7 rounded-full bg-black"
              style={{ transform: travelTransform }}
            />
            <span className="block size-7 rounded-full bg-black" />
          </div>
        </>
      )}
      {canWiden && (
        <Button
          variant="ghost"
          size="icon"
          className={`artifact-mode-circle relative z-10 size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground ${
            filterActive ? "border-transparent! bg-transparent! hover:bg-transparent!" : ""
          }`}
          style={
            morphState.active
              ? {
                  transform: travelTransform,
                  opacity: collapsed ? 0 : 1,
                }
              : undefined
          }
          aria-label={widenLabel}
          title={widenLabel}
          aria-pressed={widened}
          onClick={toggleWiden}
          onTransitionEnd={(event) => {
            if (
              event.target === event.currentTarget &&
              event.propertyName === "transform" &&
              panelOpen &&
              morphState.active &&
              !collapsed
            ) {
              setMorphState({ active: false, collapsed: false });
            }
          }}
        >
          {widened ? (
            <Minimize2 className="size-3.5" aria-hidden="true" />
          ) : (
            <Maximize2 className="size-3.5" aria-hidden="true" />
          )}
        </Button>
      )}
      <SheetClose
        render={
          <Button
            variant="ghost"
            size="icon"
            className={`artifact-mode-circle relative z-10 size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground ${
              filterActive ? "border-transparent! bg-transparent! hover:bg-transparent!" : ""
            }`}
            aria-label={copy.close}
            title={copy.close}
          />
        }
      >
        <X className="size-3.5" aria-hidden="true" />
      </SheetClose>
    </div>
  );
}

type Root = { id: string; name: string };
const VIEWS = ["artifacts", "files", "diff", "preview"] as const;
const SHORT_VIEW_KEYS = {
  artifacts: "artifactsShort",
  files: "filesShort",
  diff: "diffShort",
  preview: "previewShort",
} as const;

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
  liquidGlassActive = false,
}: ArtifactBrowserControls & {
  session: {
    client: WebClient;
    access?: Access | null;
    current?: ConversationSessionSummary;
    selected: string;
    locale: InteractionLocale;
    embedded?: boolean;
  };
  surface: SessionSurface;
  components: ArtifactBrowserUI;
  livePreview?: ReactNode;
  nativeFileAction?: (action: "open" | "reveal", entry: ArtifactEntry) => void;
  isMacOS?: boolean;
  liquidGlassActive?: boolean;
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
  const [dirTrail, setDirTrail] = useState<Array<{ id: string; name: string }>>([]);
  const [entryPathSegments, setEntryPathSegments] = useState<string[]>();
  const [markdownViewOverride, setMarkdownViewOverride] = useState<"preview" | "source">();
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
  const scrollBodyRef = useRef<HTMLDivElement>(null);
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
    setEntryPathSegments(undefined);
    setMarkdownViewOverride(undefined);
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
    async (
      directoryId?: string,
      older?: string,
      target?: typeof reference,
      nextTrail?: Array<{ id: string; name: string }>,
    ): Promise<void> => {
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
          if (g === generation.current) {
            setListing(result);
            setDirTrail(!result.parentId ? [] : (nextTrail ?? []));
          }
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
          setError({
            text: message(e),
            retry: () => void load(directoryId, older, target, nextTrail),
          });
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
    setDirTrail([]);
    setArtifacts([]);
    setDiff(undefined);
    setCursor(undefined);
    if (open && workspaceId && !previewOnly) {
      const target = tab === "artifacts" && !openedReference.current ? reference : undefined;
      void load(undefined, undefined, target, []);
    }
    return () => {
      generation.current++;
      requests.current?.abort();
    };
  }, [open, workspaceId, tab, kind, selected, current?.workspace_id, load, previewOnly, reference]);
  const preview = useCallback(
    async (item: ArtifactEntry, path?: string[]) => {
      if (!open || previewExiting) return;
      requests.current?.abort();
      const abort = new AbortController();
      requests.current = abort;
      const g = ++generation.current;
      setLoading(true);
      setError(undefined);
      resetPreview();
      setEntryPathSegments(path);
      try {
        await readPreview(item, abort.signal, g);
      } catch (e) {
        if (g === generation.current && !abort.signal.aborted)
          setError({ text: message(e), retry: () => void preview(item, path) });
      } finally {
        if (g === generation.current) setLoading(false);
      }
    },
    [resetPreview, readPreview, message, open, previewExiting],
  );
  function openListedEntry(item: ArtifactEntry) {
    if (!open || previewExiting) return;
    if (item.kind === "directory") {
      void load(item.id, undefined, undefined, [...dirTrail, { id: item.id, name: item.name }]);
      return;
    }
    const path = tab === "files" ? [...dirTrail.map((dir) => dir.name), item.name] : undefined;
    void preview(item, path);
  }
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
          expectedRevision: entry.revision,
        },
        requests.current?.signal,
      );
      if (g === generation.current) {
        if (result.revision !== entry.revision) {
          setError({ text: copy.changed });
          return;
        }
        setDownload(result);
        setError(undefined);
      }
    } catch (e) {
      if (g === generation.current) {
        setDownload(undefined);
        setError(
          e instanceof ApiError && e.status === 409
            ? { text: copy.changed }
            : { text: message(e), retry: () => void downloadFile() },
        );
      }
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
  const effectiveMarkdownView: "preview" | "source" =
    markdownViewOverride ??
    (hasValidLineRange(textPreview?.text, textPreview?.lines) ? "source" : "preview");
  const canUseNativeFileAction = Boolean(
    nativeFileAction && workspaceId && workspaceId === current?.workspace_id,
  );
  const rootPicker =
    roots.length > 1 && tab !== "preview" ? (
      <>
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
            className="h-[26px] min-w-0 max-w-28 flex-1 rounded-md border-border/70 bg-background px-2 text-xs shadow-none focus-visible:ring-2"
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
      </>
    ) : null;
  function fileHeader(listBack: boolean) {
    if (!entry) return null;
    const allowNative = listBack && entry.kind === "file" && canUseNativeFileAction;
    return (
      <ArtifactFileHeader
        entry={entry}
        copy={copy}
        surface={surface}
        formattedSize={formatFileSize(entry.size, locale)}
        listBack={listBack}
        loading={loading}
        rootPicker={listBack ? rootPicker : undefined}
        embedded={embedded}
        pathSegments={tab === "files" ? entryPathSegments : undefined}
        text={textPreview?.text}
        markdownView={effectiveMarkdownView}
        onMarkdownViewChange={setMarkdownViewOverride}
        onBack={backToList}
        canOpenNative={allowNative && /\.(png|jpe?g|webp|gif|pdf)$/i.test(entry.name)}
        canRevealNative={allowNative}
        isMacOS={isMacOS}
        onOpenNative={() => nativeFileAction?.("open", entry)}
        onRevealNative={() => nativeFileAction?.("reveal", entry)}
        download={download}
        onRequestDownload={() => void downloadFile()}
      />
    );
  }
  function previewBody() {
    if (!entry) return null;
    return (
      <div className="flex min-h-full min-w-0 flex-col [&_audio]:max-w-full">
        <ArtifactPreview
          entry={entry}
          ticket={previewExiting && ticket?.kind === "html" ? undefined : ticket}
          locale={locale}
          markdownView={effectiveMarkdownView}
          scrollContainer={scrollBodyRef}
          {...textPreview}
          onMediaRef={setMedia}
          onLoadedMetadata={previewExiting ? undefined : restorePlayback}
          onMediaError={previewExiting ? undefined : () => setError({ text: copy.mediaError })}
          openLabel={copy.open}
          emptyText={copy.emptyDocument}
        />
      </div>
    );
  }
  if (previewOnly) {
    if (!open) return null;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {fileHeader(false)}
        <div
          ref={scrollBodyRef}
          data-artifact-scroll=""
          className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
        >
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
          {previewBody()}
        </div>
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
      <ArtifactPanel
        key={filesAllowed ? "files" : "activity"}
        open={displayedAlternate ? !displayedAlternate.onExit : open}
        releaseOnClose={tab === "preview" || entry?.previewKind === "html"}
        alternate={displayedAlternate?.content}
        onAlternateExit={alternate?.onExit}
        labelledBy={displayedAlternate?.labelledBy ?? titleId}
        onClose={displayedAlternate?.onClose ?? (() => setOpen(false))}
      >
        <SheetTitle id={titleId} className="sr-only">
          {copy.title}
        </SheetTitle>
        <Tabs
          key={browserSerial}
          value={tab}
          onValueChange={(value) => setTab(value as typeof tab)}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <div
            data-artifact-mode-bar=""
            className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3"
          >
            <TabsList
              variant="line"
              className="flex h-11 min-w-0 items-stretch gap-1 p-0"
              aria-label={copy.views}
            >
              {views.map((value) => {
                const shortLabel = copy[SHORT_VIEW_KEYS[value]];
                const artifactBadge =
                  value === "artifacts" && artifacts.length > 0
                    ? cursor
                      ? `${artifacts.length}+`
                      : String(artifacts.length)
                    : undefined;
                return (
                  <TabsTrigger
                    key={value}
                    value={value}
                    aria-label={copy[value]}
                    title={copy[value]}
                    className="h-11 min-w-0 shrink-0 gap-1 px-2 text-xs after:bg-foreground group-data-horizontal/tabs:after:inset-x-1 group-data-horizontal/tabs:after:bottom-0 group-data-horizontal/tabs:after:h-[1.5px] group-data-[variant=line]/tabs-list:focus-visible:bg-accent"
                  >
                    <span className="truncate">{shortLabel}</span>
                    {artifactBadge && (
                      <span
                        aria-hidden="true"
                        className="rounded-full bg-muted px-1.5 py-px text-[10px] font-medium tabular-nums text-muted-foreground"
                      >
                        {artifactBadge}
                      </span>
                    )}
                  </TabsTrigger>
                );
              })}
            </TabsList>
            <ModeBarControls
              copy={copy}
              liquidGlassActive={liquidGlassActive}
              Button={Button}
              SheetClose={SheetClose}
            />
          </div>
          {(!fileView || !entry) && rootPicker && (
            <div
              data-artifact-subbar=""
              className="flex h-[38px] shrink-0 items-center gap-2 border-b border-border/70 px-3"
            >
              {rootPicker}
            </div>
          )}
          <TabsContent data-artifact-view="" value={tab} className="flex min-h-0 flex-1 flex-col">
            {tab === "preview" ? (
              open && livePreview
            ) : (
              <>
                {fileView && entry && fileHeader(true)}
                <div
                  ref={scrollBodyRef}
                  data-artifact-scroll=""
                  className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
                >
                  {!roots.length && !loading && !error && (
                    <p className="text-xs text-muted-foreground">{copy.authorize}</p>
                  )}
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
                            className="h-9 w-full bg-background text-xs"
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
                      {diff && <ArtifactDiff diff={diff} copy={copy} />}
                      {diff === null && <p className="text-sm">{copy.noDiff}</p>}
                    </>
                  )}
                  {error && (
                    <div className="flex flex-wrap items-center gap-2">
                      <p role="alert" className="break-words text-sm text-destructive-text">
                        {error.text}
                      </p>
                      {error.retry && (
                        <Button
                          variant="outline"
                          size="content"
                          disabled={loading}
                          onClick={error.retry}
                        >
                          {copy.retry}
                        </Button>
                      )}
                    </div>
                  )}
                  {loading &&
                    (entry
                      ? !ticket && !textPreview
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
                    <div className="min-w-0 space-y-2">
                      {tab === "files" && listing?.parentId && (
                        <Button
                          className="h-9 gap-2 px-2 text-xs text-muted-foreground"
                          variant="ghost"
                          disabled={loading}
                          onClick={() =>
                            void load(listing.parentId, undefined, undefined, dirTrail.slice(0, -1))
                          }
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
                                className="group flex min-h-11 w-full min-w-0 items-center justify-start gap-2.5 rounded-lg px-2 py-2 text-left font-normal hover:bg-muted/60"
                                aria-label={item.name}
                                title={item.name}
                                onClick={() => openListedEntry(item)}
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
                        roots.length > 0 &&
                        !(tab === "files" ? listing?.entries.length : artifacts.length) && (
                          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center text-muted-foreground">
                            <FolderOpen className="size-5" aria-hidden="true" />
                            <p className="text-xs">{copy.empty}</p>
                          </div>
                        )}
                      {tab === "artifacts" && cursor && (
                        <div className="border-t pt-3">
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
                  {fileView && entry && previewBody()}
                </div>
              </>
            )}
          </TabsContent>
        </Tabs>
      </ArtifactPanel>
    </>
  );
}
