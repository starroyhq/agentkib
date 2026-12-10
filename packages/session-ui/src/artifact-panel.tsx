import {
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
  GroupProps,
  PanelImperativeHandle,
  PanelProps,
  SeparatorProps,
} from "react-resizable-panels";
import { useSessionPlatform } from "./session-platform";
import { TranscriptFileLinks, type TranscriptLinkActivation } from "./transcript-file-links";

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
  labelledBy: string;
  onClose: () => void;
}

export interface ArtifactPanelLayout {
  docked: boolean;
  canWiden: boolean;
  widened: boolean;
  toggleWiden: () => void;
}

type PreviewPlacement = "overlay" | "center" | "pinned";
const DEFAULT_PANEL_WIDTH = 460;
const MIN_PANEL_WIDTH = 340;
const PREVIEW_WIDTH = 480;
const ArtifactWidthContext = createContext<{
  width: RefObject<number>;
  previewPlacement?: PreviewPlacement;
} | null>(null);

const ArtifactPanelLayoutContext = createContext<ArtifactPanelLayout>({
  docked: false,
  canWiden: false,
  widened: false,
  toggleWiden: () => {},
});

export function useArtifactPanelLayout(): ArtifactPanelLayout {
  return useContext(ArtifactPanelLayoutContext);
}

function placementForPreview(stage: number): PreviewPlacement {
  if (stage < 720 + PREVIEW_WIDTH) return "overlay";
  if (stage < 768 + 2 * (PREVIEW_WIDTH + 40)) return "center";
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
  const width = useRef(DEFAULT_PANEL_WIDTH);
  const stage = useRef<HTMLDivElement>(null);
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
  return (
    <ArtifactWidthContext value={{ width, previewPlacement }}>
      <div ref={stage} className="relative flex min-h-0 min-w-0 flex-1">
        <ResizablePanelGroup
          orientation="horizontal"
          className="mx-auto min-h-0 min-w-0 flex-1"
          style={previewPlacement === "center" ? { maxWidth: 768 + PREVIEW_WIDTH + 24 } : undefined}
        >
          <ResizablePanel
            id="conversation"
            minSize="35%"
            className="flex min-h-0 min-w-0 flex-col overflow-hidden!"
          >
            <TranscriptFileLinks value={{ ...onOpenFile, openWeb: onOpenWeb, canPreviewWeb }}>
              {children}
            </TranscriptFileLinks>
          </ResizablePanel>
          {browser}
        </ResizablePanelGroup>
      </div>
    </ArtifactWidthContext>
  );
}

/** A stable portal host keeps media mounted when switching between docked and sheet layouts. */
export function ArtifactPanel({ children, alternate, labelledBy, onClose }: ArtifactPanelProps) {
  const { ResizableHandle, ResizablePanel, Sheet, SheetContent } = useSessionPlatform().components;
  const geometry = useContext(ArtifactWidthContext);
  const width = geometry?.width;
  const placement = geometry?.previewPlacement;
  const panelRef = useRef<PanelImperativeHandle | null>(null);
  const restoreWidth = useRef(DEFAULT_PANEL_WIDTH);
  const [widened, setWidened] = useState(false);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1280px)").matches);
  const docked = placement ? placement !== "overlay" : wide;
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1280px)");
    const update = () => setWide(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (docked || !host) return;
    const popup = host.querySelector<HTMLElement>('[data-slot="sheet-content"]');
    if (popup && !popup.contains(document.activeElement)) popup.focus();
  }, [docked, host]);
  const reservesWidth = placement ? placement === "center" : wide;
  const canWiden = Boolean(width && reservesWidth && !placement);
  const toggleWiden = useCallback(() => {
    if (!canWiden || !width) return;
    setWidened((current) => {
      if (!current) {
        restoreWidth.current = Math.max(MIN_PANEL_WIDTH, width.current || DEFAULT_PANEL_WIDTH);
        panelRef.current?.resize("55%");
        return true;
      }
      panelRef.current?.resize(restoreWidth.current);
      return false;
    });
  }, [canWiden, width]);
  const layout = useMemo<ArtifactPanelLayout>(
    () => ({ docked, canWiden, widened, toggleWiden }),
    [docked, canWiden, widened, toggleWiden],
  );
  const content = (
    <ArtifactPanelLayoutContext value={layout}>
      <div
        ref={setHost}
        className={
          placement === "pinned"
            ? "absolute inset-y-2.5 right-[18px] w-[480px]"
            : "h-full min-h-0 min-w-0"
        }
      />
      {host && (
        <Sheet
          open
          modal={!docked}
          disablePointerDismissal={docked}
          onOpenChange={(open) => !open && onClose()}
        >
          <SheetContent
            container={host}
            docked={docked}
            className={
              placement === "overlay"
                ? "absolute top-[calc(var(--window-toolbar-height,0px)+0.625rem)] right-3.5 bottom-2.5 h-auto w-[min(calc(100%-1.75rem),480px)] rounded-xl border"
                : placement
                  ? "rounded-xl border"
                  : !docked
                    ? "top-[var(--window-toolbar-height,0px)] bottom-0 h-auto w-[min(calc(100%-1.75rem),480px)]"
                    : undefined
            }
            role={docked ? "complementary" : "dialog"}
            aria-modal={docked ? undefined : true}
            aria-labelledby={labelledBy}
            finalFocus={() => {
              const active = document.activeElement;
              if (active && active !== document.body && !host.contains(active)) return false;
              return true;
            }}
          >
            {alternate}
            <div className={alternate ? "hidden" : "contents"}>{children}</div>
          </SheetContent>
        </Sheet>
      )}
    </ArtifactPanelLayoutContext>
  );
  if (!width) return content;
  return (
    <>
      <ResizableHandle
        aria-labelledby={labelledBy}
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
        panelRef={panelRef}
        defaultSize={reservesWidth ? (placement ? PREVIEW_WIDTH : width.current) : 0}
        minSize={reservesWidth ? (placement ? 320 : MIN_PANEL_WIDTH) : 0}
        maxSize={reservesWidth ? (placement ? PREVIEW_WIDTH : "60%") : 0}
        groupResizeBehavior="preserve-pixel-size"
        style={{ overflow: "visible" }}
        className="h-full min-h-0 min-w-0"
        onResize={(size) => {
          if (!placement && wide && size.inPixels >= MIN_PANEL_WIDTH) {
            width.current = size.inPixels;
          }
        }}
      >
        {content}
      </ResizablePanel>
    </>
  );
}
