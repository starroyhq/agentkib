import {
  memo,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import type { Dialog } from "@base-ui/react/dialog";
import type {
  GroupImperativeHandle,
  GroupProps,
  PanelProps,
  SeparatorProps,
} from "react-resizable-panels";
import {
  ActivityDockContext,
  SessionActivitySurface,
  useConversationColumn,
} from "./session-activity-dock";
import { useSessionPlatform } from "./session-platform";
import { TranscriptFileLinks, type TranscriptLinkActivation } from "./transcript-file-links";
import {
  conversationMinWidth,
  dockAvailableWidth,
  dockResizeTarget,
  fileDockMaxPercent,
  fileDockMinWidth,
  resolveDockWidth,
  useArtifactDockMotion,
  type ArtifactDockWidth,
} from "./use-artifact-dock-motion";

export interface ArtifactPanelsUI {
  ResizablePanelGroup: ComponentType<GroupProps>;
  ResizablePanel: ComponentType<PanelProps>;
  ResizableHandle: ComponentType<SeparatorProps>;
  Sheet: typeof Dialog.Root;
  SheetContent: ComponentType<
    Dialog.Popup.Props & {
      container?: HTMLElement | RefObject<HTMLElement | null> | null;
      docked?: boolean;
    }
  >;
}

export interface ArtifactPanelProps {
  children: ReactNode;
  alternate?: ReactNode;
  onAlternateExit?: () => void;
  labelledBy: string;
  open?: boolean;
  releaseOnClose?: boolean;
  onClose: () => void;
}

const ArtifactPanelOpenContext = createContext(true);

export function useArtifactPanelOpen() {
  return useContext(ArtifactPanelOpenContext);
}

type PreviewPlacement = "overlay" | "center" | "pinned";
type PanelLayout = PreviewPlacement | "dock" | "sheet";
type PanelView = "files" | "alternate";
const previewWidth = 480;
const defaultFileWidth = 460;

const ArtifactPanelLayoutContext = createContext({
  canWiden: false,
  widened: false,
  toggleWiden: () => {},
});
export function useArtifactPanelLayout() {
  return useContext(ArtifactPanelLayoutContext);
}
const ArtifactWidthContext = createContext<{
  width: RefObject<ArtifactDockWidth>;
  dockOpen: RefObject<boolean>;
  widthBeforeWiden: number | undefined;
  setWidthBeforeWiden(width: number | undefined): void;
  previewPlacement?: PreviewPlacement;
} | null>(null);

function placementForPreview(stage: number): PreviewPlacement {
  if (stage < 720 + previewWidth) return "overlay";
  if (stage < 768 + 2 * (previewWidth + 40)) return "center";
  return "pinned";
}

export function ArtifactWorkspace({
  children,
  browser,
  onOpenFile,
  onOpenWeb,
  canPreviewWeb,
  webPreviewOpen = false,
}: {
  children: ReactNode;
  browser: ReactNode;
  onOpenFile?: ComponentProps<typeof TranscriptFileLinks>["value"];
  onOpenWeb?: (url: URL, activation: TranscriptLinkActivation) => boolean;
  canPreviewWeb?: boolean;
  webPreviewOpen?: boolean;
}) {
  const { ResizablePanelGroup, ResizablePanel } = useSessionPlatform().components;
  // Only a change to the column should slide, never a change to its contents.
  const dockOpen = useRef(false);
  const conversation = useConversationColumn();
  const stage = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const groupApi = useRef<GroupImperativeHandle>(null);
  const fittedDock = useRef<HTMLElement | null>(null);
  const width = useRef<ArtifactDockWidth>({
    preferred: defaultFileWidth,
    readAllocation: (panel) =>
      fittedDock.current === panel
        ? groupApi.current?.getLayout()["conversation-files"]
        : undefined,
  });
  const [widthBeforeWiden, setWidthBeforeWiden] = useState<number>();
  const [placement, setPlacement] = useState<PreviewPlacement>("overlay");
  useLayoutEffect(() => {
    if (!webPreviewOpen || !stage.current) return;
    const node = stage.current;
    const read = () => setPlacement(placementForPreview(node.clientWidth));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, [webPreviewOpen]);
  const previewPlacement = webPreviewOpen ? placement : undefined;
  const onLayoutChanged: GroupProps["onLayoutChanged"] = (layout) => {
    const panel = group.current?.querySelector<HTMLElement>("#conversation-files");
    const percent = layout["conversation-files"];
    if (!panel || percent === undefined || previewPlacement) {
      fittedDock.current = null;
      return;
    }
    if (!dockOpen.current) return;
    const available = dockAvailableWidth(panel);
    if (available <= 0) return;
    if (fittedDock.current === panel) return;
    fittedDock.current = panel;
    // A fresh registration may restore an old percentage. Start this column
    // at the remembered pixel preference, fitted to the current stage.
    const fitted = (resolveDockWidth(width.current.preferred, available) / available) * 100;
    groupApi.current?.setLayout({ conversation: 100 - fitted, "conversation-files": fitted });
    // The first setLayout can run before the group subscribes to layout changes.
    width.current.syncEntrance?.();
  };
  return (
    <ArtifactWidthContext
      value={{ width, dockOpen, previewPlacement, widthBeforeWiden, setWidthBeforeWiden }}
    >
      <div
        ref={stage}
        className="relative flex min-h-0 min-w-0 flex-1 motion-reduce:[&>[data-group]>[data-panel]]:transition-none"
      >
        <ResizablePanelGroup
          orientation="horizontal"
          elementRef={group}
          groupRef={groupApi}
          onLayoutChanged={onLayoutChanged}
          resizeTargetMinimumSize={dockResizeTarget}
          className="mx-auto min-h-0 min-w-0 flex-1 overflow-clip!"
          style={previewPlacement === "center" ? { maxWidth: 768 + previewWidth + 24 } : undefined}
        >
          <ResizablePanel
            id="conversation"
            elementRef={conversation}
            minSize={conversationMinWidth}
            className="relative flex min-h-0 min-w-0 overflow-hidden!"
          >
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <TranscriptFileLinks value={{ ...onOpenFile, openWeb: onOpenWeb, canPreviewWeb }}>
                {children}
              </TranscriptFileLinks>
            </div>
            <SessionActivitySurface
              previewInset={previewPlacement === "pinned" ? previewWidth + 40 : undefined}
            />
          </ResizablePanel>
          <TranscriptFileLinks value={{ openWeb: onOpenWeb, canPreviewWeb }}>
            {browser}
          </TranscriptFileLinks>
        </ResizablePanelGroup>
      </div>
    </ArtifactWidthContext>
  );
}

// Requests and media stop on close. Keep the last rendered file view for the exit.
const FileContents = memo(
  function FileContents({
    children,
  }: Pick<ArtifactPanelProps, "children" | "open" | "releaseOnClose">) {
    return children;
  },
  (previous, next) => !next.open && !previous.releaseOnClose,
);

/** A stable portal host keeps media mounted when switching between docked and sheet layouts. */
export function ArtifactPanel({
  children,
  alternate,
  onAlternateExit,
  labelledBy,
  open = true,
  releaseOnClose,
  onClose,
}: ArtifactPanelProps) {
  const { ResizableHandle, ResizablePanel, Sheet, SheetContent } = useSessionPlatform().components;
  const geometry = useContext(ArtifactWidthContext);
  const width = geometry?.width;
  const placement = geometry?.previewPlacement;
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [present, setPresent] = useState<{ view: PanelView; layout: PanelLayout }>();
  const release = useCallback(() => setPresent(undefined), []);
  const [wide, setWide] = useState(
    () => window.matchMedia?.("(min-width: 1280px)")?.matches === true,
  );
  const layout = placement ?? (wide ? "dock" : "sheet");
  const docked = layout !== "overlay" && layout !== "sheet";
  const closeActivityFloat = useContext(ActivityDockContext)?.closeFloating;
  useLayoutEffect(() => {
    // Switching files to a modal frees width before its portal can take focus.
    if (open && !docked) closeActivityFloat?.();
  }, [closeActivityFloat, docked, open]);
  const view = alternate ? "alternate" : "files";
  const dock = layout === "dock" ? width : undefined;
  const samePresentation = present?.view === view && present.layout === layout;
  const retained = samePresentation && (view === "files" || (!!dock && !!onAlternateExit));
  const dockWidth = open || retained ? dock : undefined;
  // Changing defaultSize re-registers the panel and cancels an active grip.
  // Remember resizes for the next mount, even when a file arrives during this one.
  const initialWidth = useMemo(() => dockWidth?.current.preferred, [dockWidth]);
  const { panel, panelApi } = useArtifactDockMotion(
    open,
    view,
    dockWidth,
    geometry?.dockOpen,
    release,
  );
  useLayoutEffect(() => {
    // An exit can hold its existing placement, but must not create a new column.
    if (open && host && !samePresentation) setPresent({ view, layout });
    else if (!open && !retained) release();
  }, [host, layout, open, release, retained, samePresentation, view]);
  useLayoutEffect(() => {
    if (!alternate || !retained) onAlternateExit?.();
  }, [alternate, onAlternateExit, retained]);
  useEffect(() => {
    const query = window.matchMedia?.("(min-width: 1280px)");
    if (!query) return;
    const update = () => setWide(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (!open || docked || !host) return;
    const popup = host.querySelector<HTMLElement>('[data-slot="sheet-content"]');
    if (popup && !popup.contains(document.activeElement)) popup.focus();
  }, [docked, host, open]);
  if (!open && !retained) return null;
  const reservesWidth = layout === "dock" || layout === "center";
  const canWiden = (open || retained) && layout === "dock" && !!width && !alternate;
  const widened = geometry?.widthBeforeWiden !== undefined;
  const toggleWiden = () => {
    const node = panel.current;
    if (!open || !canWiden || !width || !node || !geometry) return;
    const room = dockAvailableWidth(node);
    if (room <= 0) return;
    const previous = width.current.preferred;
    const preferred = geometry.widthBeforeWiden ?? Math.max(previous, room * 0.55);
    const fitted = resolveDockWidth(preferred, room);
    if (!widened && fitted <= node.getBoundingClientRect().width + 1) return;
    geometry.setWidthBeforeWiden(widened ? undefined : previous);
    width.current.preferred = preferred;
    panelApi.current?.resize(fitted);
    width.current.syncEntrance?.();
  };
  const content = (
    <>
      <div
        ref={setHost}
        style={dockWidth ? { width: "var(--artifact-slide-width, auto)" } : undefined}
        className={
          placement === "pinned"
            ? "absolute inset-y-2.5 right-[18px] w-[480px]"
            : "h-full min-h-0 min-w-0 [&_[data-slot=sheet-overlay]]:ease-[ease-out] starting:[&_[data-slot=sheet-overlay]]:opacity-0"
        }
      />
      {host && (
        <Sheet
          open={open || (!!dockWidth && retained)}
          onOpenChangeComplete={(shown) => {
            if (!shown && !open) release();
          }}
          modal={!docked}
          disablePointerDismissal={docked}
          onOpenChange={(shown) => open && !shown && onClose()}
        >
          <SheetContent
            container={host}
            docked={docked}
            className={
              placement === "overlay"
                ? "absolute inset-y-2.5 right-3.5 h-auto w-[min(calc(100%-1.75rem),480px)] rounded-xl border"
                : placement
                  ? "rounded-xl border"
                  : docked
                    ? undefined
                    : "top-[var(--window-toolbar-height,0px)] bottom-0 h-auto w-[min(100%,480px)] ease-[cubic-bezier(0.22,1,0.36,1)] starting:translate-x-full"
            }
            role={docked ? "complementary" : "dialog"}
            aria-modal={docked ? undefined : true}
            aria-labelledby={labelledBy}
            aria-hidden={!open || undefined}
            inert={!open}
            finalFocus={() => {
              const active = document.activeElement;
              if (active && active !== document.body && !host.contains(active)) return false;
              return true;
            }}
          >
            <ArtifactPanelOpenContext value={open}>
              {alternate}
              <div className={alternate ? "hidden" : "contents"} inert={!open || !!alternate}>
                <ArtifactPanelLayoutContext value={{ canWiden, widened, toggleWiden }}>
                  <FileContents open={open} releaseOnClose={releaseOnClose}>
                    {children}
                  </FileContents>
                </ArtifactPanelLayoutContext>
              </div>
            </ArtifactPanelOpenContext>
          </SheetContent>
        </Sheet>
      )}
    </>
  );
  if (!width) return content;
  return (
    <>
      <ResizableHandle
        aria-labelledby={labelledBy}
        disabled={!open}
        aria-disabled={!open || undefined}
        className={
          placement === "center"
            ? "w-6 pointer-events-none"
            : reservesWidth
              ? "transition-colors hover:bg-ring/40"
              : "hidden"
        }
      />
      <ResizablePanel
        id="conversation-files"
        elementRef={panel}
        panelRef={panelApi}
        defaultSize={reservesWidth ? (placement ? previewWidth : initialWidth) : 0}
        minSize={reservesWidth ? (placement ? previewWidth : fileDockMinWidth) : 0}
        maxSize={reservesWidth ? (placement ? previewWidth : `${fileDockMaxPercent}%`) : 0}
        groupResizeBehavior="preserve-pixel-size"
        style={{ overflow: reservesWidth && !placement ? "clip" : "visible" }}
        className="h-full min-h-0 min-w-0"
      >
        {content}
      </ResizablePanel>
    </>
  );
}
