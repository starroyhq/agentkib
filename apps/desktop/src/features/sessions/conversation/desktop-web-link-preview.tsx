import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
import type {
  WebLinkPreviewFailure,
  WebLinkPreviewRequest,
  WebLinkPreviewState,
} from "../../../../electron/api";

const iconClass = "size-8 shrink-0 rounded-md text-muted-foreground";
const toastOverlaySelector = '[data-sonner-toast]:not([data-visible="false"])';
// The main process normally publishes a terminal state after 15s, even if navigation hangs.
const previewResponseTimeoutMs = 16_000;
const overlaySelector =
  '[role="alertdialog"], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], ' +
  toastOverlaySelector;
const navigationWords = {
  "zh-CN": ["后退", "前进", "刷新", "不安全"],
  "zh-Hant": ["上一頁", "下一頁", "重新整理", "不安全"],
  "en-US": ["Back", "Forward", "Reload", "Not secure"],
  "ja-JP": ["戻る", "進む", "再読み込み", "保護されていません"],
} as const;

type PreviewFailure = WebLinkPreviewFailure | "unavailable";
const failureWords: Record<LivePreviewProps["locale"], Record<PreviewFailure, string>> = {
  "zh-CN": {
    "address-blocked": "此地址不允许在预览中打开。",
    "authentication-required": "此页面需要身份验证。",
    "load-failed": "网页加载失败。",
    "no-document": "页面未返回可预览的网页。",
    "process-exited": "网页预览已中断。",
    "retry-unavailable": "无法确认预览地址，请从会话重新打开链接。",
    "timed-out": "网页预览加载超时。",
    unavailable: "无法启动网页预览。",
  },
  "zh-Hant": {
    "address-blocked": "此位址不允許在預覽中開啟。",
    "authentication-required": "此頁面需要身分驗證。",
    "load-failed": "網頁載入失敗。",
    "no-document": "頁面未傳回可預覽的網頁。",
    "process-exited": "網頁預覽已中斷。",
    "retry-unavailable": "無法確認預覽位址，請從對話重新開啟連結。",
    "timed-out": "網頁預覽載入逾時。",
    unavailable: "無法啟動網頁預覽。",
  },
  "en-US": {
    "address-blocked": "This address can’t be opened in the preview.",
    "authentication-required": "This page requires authentication.",
    "load-failed": "The page failed to load.",
    "no-document": "The address didn’t return a page to preview.",
    "process-exited": "The preview was interrupted.",
    "retry-unavailable":
      "The preview address couldn’t be confirmed. Open the link again from the conversation.",
    "timed-out": "The preview took too long to load.",
    unavailable: "The web preview couldn’t start.",
  },
  "ja-JP": {
    "address-blocked": "このアドレスはプレビューで開けません。",
    "authentication-required": "このページを開くには認証が必要です。",
    "load-failed": "ページの読み込みに失敗しました。",
    "no-document": "プレビューできるページが返されませんでした。",
    "process-exited": "Web プレビューが中断されました。",
    "retry-unavailable":
      "プレビューのアドレスを確認できません。会話からリンクを開き直してください。",
    "timed-out": "Web プレビューの読み込みがタイムアウトしました。",
    unavailable: "Web プレビューを開始できませんでした。",
  },
};

type Attempt = {
  requestId: string;
  linkUrl: string;
  sequence: number;
  snapshot?: WebLinkPreviewState;
  failure?: "unavailable" | "timed-out";
};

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
  const [attempt, setAttempt] = useState<Attempt>();
  const activeRequest = useRef<string>(undefined);
  const viewport = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  const acceptSnapshot = useCallback((snapshot: WebLinkPreviewState) => {
    setAttempt((current) =>
      current?.requestId === snapshot.requestId &&
      !current.failure &&
      (current.snapshot?.revision ?? -1) < snapshot.revision
        ? { ...current, snapshot }
        : current,
    );
  }, []);
  useLayoutEffect(() => {
    const subscription = desktopApi().events.onWebLinkPreviewChanged((update) => {
      if (update.requestId !== activeRequest.current) return;
      if ("closed" in update) close.current?.();
      else acceptSnapshot(update);
    });
    return () => {
      subscription();
      const requestId = activeRequest.current;
      activeRequest.current = undefined;
      if (requestId) void send({ kind: "close", requestId }).catch(() => undefined);
    };
  }, [acceptSnapshot]);

  const { url, sequence } = linkRequest;
  const startPreview = useCallback(
    (previousRequestId?: string) => {
      const requestId = crypto.randomUUID();
      activeRequest.current = requestId;
      setAttempt({ requestId, linkUrl: url, sequence });
      const request: WebLinkPreviewRequest = previousRequestId
        ? { kind: "retry", requestId, previousRequestId }
        : { kind: "open", requestId, url };
      void send(request).then(
        (snapshot) => {
          if (snapshot && activeRequest.current === requestId) acceptSnapshot(snapshot);
        },
        () => {
          if (activeRequest.current !== requestId) return;
          setAttempt((current) =>
            current?.requestId === requestId && !current.snapshot && !current.failure
              ? { ...current, failure: "unavailable" }
              : current,
          );
        },
      );
    },
    [acceptSnapshot, sequence, url],
  );
  useLayoutEffect(() => {
    startPreview();
  }, [startPreview]);

  const current = attempt?.linkUrl === url && attempt.sequence === sequence ? attempt : undefined;
  const requestId = current?.requestId;
  const snapshot = current?.snapshot;
  const failure = current?.failure ?? snapshot?.failure;
  const loading = !failure && (snapshot?.loading ?? true);
  useEffect(() => {
    if (!requestId || !loading) return;
    // Fallback when native preview status does not reach the renderer.
    const timeout = setTimeout(() => {
      setAttempt((attempt) =>
        attempt?.requestId === requestId && !attempt.failure && (attempt.snapshot?.loading ?? true)
          ? { ...attempt, failure: "timed-out" }
          : attempt,
      );
    }, previewResponseTimeoutMs);
    return () => clearTimeout(timeout);
  }, [loading, requestId]);
  const canRetry =
    requestId &&
    failure !== "address-blocked" &&
    failure !== "retry-unavailable" &&
    snapshot?.retryAvailable !== false;
  const committed = !loading && !failure && snapshot?.url ? new URL(snapshot.url) : undefined;
  const visibleUrl = committed?.href;
  const visibleRevision = committed ? snapshot?.revision : undefined;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !requestId) return;
    let frame = 0;
    let last = "";
    const update = () => {
      const bounds = visibleUrl ? viewportBounds(node) : null;
      const key = JSON.stringify([visibleUrl, bounds]);
      if (key !== last) {
        last = key;
        void send({
          kind: "bounds",
          requestId,
          bounds,
          url: visibleUrl,
          revision: visibleRevision,
        }).catch(() => undefined);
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
  }, [requestId, visibleRevision, visibleUrl]);
  const action = (kind: "back" | "forward" | "reload" | "focus") => {
    if (requestId && committed) void send({ kind, requestId }).catch(() => undefined);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-w-0 shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1">
        {committed && snapshot?.canGoBack && (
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
        {committed && snapshot?.canGoForward && (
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
        {failure && (
          <div className="flex flex-col items-start gap-3 p-4 text-sm">
            <div role="status">
              <p className="font-medium">{copy.linkUnavailable}</p>
              <p className="text-muted-foreground">{failureWords[locale][failure]}</p>
            </div>
            {canRetry && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (requestId && activeRequest.current === requestId) startPreview(requestId);
                }}
              >
                {copy.reload}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
