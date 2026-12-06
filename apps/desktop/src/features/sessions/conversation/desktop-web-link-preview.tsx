import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, RotateCw } from "lucide-react";
import { Button } from "@agentkib/ui/button";
import {
  LoadingSkeleton,
  isTranscriptLoopback,
  livePreviewCopy,
  type LivePreviewProps,
} from "@agentkib/session-ui";
import { api } from "@/core/api";
import { desktopApi } from "@/core/desktop";
import type { WebLinkPreviewRequest, WebLinkPreviewState } from "../../../../electron/api";

const iconClass = "size-8 shrink-0 rounded-md text-muted-foreground";
const toastOverlaySelector = '[data-sonner-toast]:not([data-visible="false"])';
const overlaySelector =
  '[role="alertdialog"], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], ' +
  toastOverlaySelector;
const navigationWords = {
  "zh-CN": ["后退", "前进", "刷新", "不安全"],
  "zh-Hant": ["上一頁", "下一頁", "重新整理", "不安全"],
  "en-US": ["Back", "Forward", "Reload", "Not secure"],
  "ja-JP": ["戻る", "進む", "再読み込み", "保護されていません"],
} as const;

function intersects(a: DOMRect, b: DOMRect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function viewportBounds(node: HTMLElement) {
  const rect = node.getBoundingClientRect();
  if (document.hidden || !rect.width || !rect.height || !node.isConnected) return null;
  const obscured = Array.from(document.querySelectorAll<HTMLElement>(overlaySelector)).some(
    (overlay) =>
      !overlay.contains(node) &&
      !overlay.hidden &&
      getComputedStyle(overlay).visibility !== "hidden" &&
      intersects(rect, overlay.getBoundingClientRect()),
  );
  if (obscured) return null;
  const x = Math.max(0, Math.ceil(rect.left));
  const y = Math.max(0, Math.ceil(rect.top));
  const width = Math.floor(Math.min(innerWidth, rect.right)) - x;
  const height = Math.floor(Math.min(innerHeight, rect.bottom)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function send(request: WebLinkPreviewRequest) {
  return desktopApi().shell.webLinkPreview(request);
}

/** The renderer owns the chrome. Native page pixels remain hidden until this address is painted. */
export function DesktopWebLinkPreview({
  locale,
  linkRequest,
  onClose,
}: Pick<LivePreviewProps, "locale" | "onClose"> & {
  linkRequest: NonNullable<LivePreviewProps["linkRequest"]>;
}) {
  const copy = livePreviewCopy(locale);
  const [back, forward, reload, insecure] = navigationWords[locale];
  const [snapshot, setSnapshot] = useState<WebLinkPreviewState>();
  const [failedRequest, setFailedRequest] = useState<number>();
  const viewport = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const subscription = desktopApi().events.onWebLinkPreviewChanged((state) => {
      if (state) setSnapshot(state);
      else close.current?.();
    });
    return () => {
      subscription();
      void send({ kind: "close" }).catch(() => undefined);
    };
  }, []);

  const { url, sequence } = linkRequest;
  useLayoutEffect(() => {
    let current = true;
    setSnapshot(undefined);
    void send({ kind: "open", url }).catch(() => {
      if (current) setFailedRequest(sequence);
    });
    return () => {
      current = false;
    };
  }, [url, sequence]);
  const failed = failedRequest === sequence || snapshot?.failed === true;
  const loading = !failed && (snapshot?.loading ?? true);
  const committed = !loading && !failed && snapshot?.url ? new URL(snapshot.url) : undefined;
  const visibleUrl = committed?.href;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    let frame = 0;
    let last = "";
    const update = () => {
      const bounds = visibleUrl ? viewportBounds(node) : null;
      const key = JSON.stringify([visibleUrl, bounds]);
      if (key !== last) {
        last = key;
        void send({ kind: "bounds", bounds, url: visibleUrl }).catch(() => undefined);
      }
      // An expanding or dismissing toast can cross the viewport between layout changes.
      if (
        visibleUrl &&
        Array.from(document.querySelectorAll(toastOverlaySelector)).some((toast) =>
          toast.getAnimations?.().some((animation) => animation.playState === "running"),
        )
      )
        frame = requestAnimationFrame(update);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const toastTransition = (event: Event) => {
      if (event.target instanceof Element && event.target.matches(toastOverlaySelector)) sync();
    };
    const resize = new ResizeObserver(sync);
    resize.observe(node);
    const changes = new MutationObserver(sync);
    changes.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "hidden",
        "data-starting-style",
        "data-ending-style",
        "data-sonner-toast",
        "data-visible",
      ],
    });
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    document.addEventListener("visibilitychange", sync);
    document.addEventListener("transitionrun", toastTransition);
    document.addEventListener("transitionend", sync);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
      document.removeEventListener("visibilitychange", sync);
      document.removeEventListener("transitionrun", toastTransition);
      document.removeEventListener("transitionend", sync);
    };
  }, [visibleUrl]);
  const action = (kind: "back" | "forward" | "reload" | "focus") =>
    void send({ kind }).catch(() => undefined);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1">
        {snapshot?.canGoBack && (
          <Button
            variant="ghost"
            size="icon"
            className={iconClass}
            aria-label={back}
            title={back}
            onClick={() => action("back")}
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        {snapshot?.canGoForward && (
          <Button
            variant="ghost"
            size="icon"
            className={iconClass}
            aria-label={forward}
            title={forward}
            onClick={() => action("forward")}
          >
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
        )}
        <div className="min-w-0 flex-1 truncate font-mono text-xs" title={visibleUrl}>
          {committed ? (
            <>
              {committed.protocol === "http:" && !isTranscriptLoopback(committed) && (
                <span className="mr-1 text-amber-700 dark:text-amber-300">{insecure}</span>
              )}
              <strong>{committed.origin}</strong>
              <span className="text-muted-foreground">
                {committed.pathname}
                {committed.search}
                {committed.hash}
              </span>
            </>
          ) : loading ? (
            <span role="status">{copy.opening}</span>
          ) : null}
        </div>
        {committed && (
          <>
            <Button
              variant="ghost"
              size="icon"
              className={iconClass}
              aria-label={reload}
              title={reload}
              onClick={() => action("reload")}
            >
              <RotateCw className="size-4" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={iconClass}
              aria-label={copy.external}
              title={copy.external}
              onClick={() => void api.openExternal(committed.href).catch(() => undefined)}
            >
              <ExternalLink className="size-4" aria-hidden="true" />
            </Button>
          </>
        )}
      </div>
      <div
        ref={viewport}
        className="relative min-h-0 flex-1"
        role="region"
        aria-label={copy.frame}
        tabIndex={committed ? 0 : undefined}
        onFocus={committed ? () => action("focus") : undefined}
      >
        {loading && <LoadingSkeleton label={copy.opening} layout="code" rows={5} className="p-4" />}
        {failed && (
          <p className="p-4 text-sm text-muted-foreground" role="status">
            {copy.linkUnavailable}
          </p>
        )}
      </div>
    </div>
  );
}
