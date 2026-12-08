import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, ExternalLink } from "lucide-react";
import {
  ApiError,
  localPreviewLabel,
  parseLocalPreviewTarget,
  type LivePreviewTicket,
  type LocalPreviewTarget,
} from "@agentkib/web-client";
import { Button, buttonVariants } from "@agentkib/ui/button";
import { Input } from "@agentkib/ui/input";
import {
  LivePreviewFrame,
  LivePreviewPicker,
  LoadingSkeleton,
  isTranscriptLoopback,
  transcriptWebUrl,
  livePreviewCopy,
  type LivePreviewProps,
} from "@agentkib/session-ui";

const ICON_BUTTON = "size-8 shrink-0 rounded-md text-muted-foreground";

function transcriptTarget(address: string): LocalPreviewTarget | null {
  const url = transcriptWebUrl(address);
  if (!url || !isTranscriptLoopback(url)) return null;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return parseLocalPreviewTarget(
    `${url.protocol}//localhost:${port}${url.pathname}${url.search}${url.hash}`,
  );
}

function RefusedAddress({ url, copy }: { url: string; copy: ReturnType<typeof livePreviewCopy> }) {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const label = copied ? copy.addressCopied : copy.copyAddress;
  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
      input.current?.focus();
    }
  }
  return (
    <>
      <Input
        ref={input}
        surface="web"
        type="text"
        readOnly
        value={url}
        aria-label={copy.address}
        className="h-8 min-w-0 flex-1 font-mono text-xs"
        onFocus={(event) => event.currentTarget.select()}
      />
      {typeof navigator.clipboard?.writeText === "function" && (
        <Button
          surface="web"
          variant="ghost"
          size="icon"
          className={ICON_BUTTON}
          aria-label={label}
          title={label}
          onClick={() => void copyAddress()}
        >
          {copied ? (
            <Check className="size-4" aria-hidden="true" />
          ) : (
            <Copy className="size-4" aria-hidden="true" />
          )}
        </Button>
      )}
    </>
  );
}

/**
 * Pages served on the computer running AgentKib. Each opened page gets a ticket from the host,
 * which shows it through the isolated preview origin; reloading asks for a new one.
 */
export function LivePreview({ client, page, live, locale, linkRequest }: LivePreviewProps) {
  const copy = livePreviewCopy(locale, "web");
  const [selected, setSelected] = useState<{ target: LocalPreviewTarget; sourceUrl?: string }>();
  const [ticket, setTicket] = useState<LivePreviewTicket>();
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState<{ text: string; retryable: boolean }>();
  const [address, setAddress] = useState("");
  const [invalid, setInvalid] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);
  function reason(error: unknown, port: number) {
    const code = error instanceof ApiError ? error.code : "";
    if (code === "live_preview_unreachable")
      return copy.unreachable.replace("{port}", String(port));
    if (code === "live_preview_port_reserved") return copy.reserved;
    if (code === "live_preview_port_blocked") return copy.blocked;
    if (error instanceof ApiError && error.status === 403) return copy.denied;
    return copy.failed;
  }
  async function open(next: LocalPreviewTarget, sourceUrl?: string) {
    pending.current?.abort();
    const abort = new AbortController();
    pending.current = abort;
    setSelected({ target: next, sourceUrl });
    setTicket(undefined);
    setFailure(undefined);
    setOpening(true);
    try {
      const issued = await client.request<LivePreviewTicket>(
        "live-preview-tickets",
        { port: next.port, path: next.path, secure: next.secure },
        abort.signal,
      );
      if (!abort.signal.aborted) setTicket(issued);
    } catch (error) {
      if (!abort.signal.aborted) {
        setFailure({
          text: reason(error, next.port),
          retryable: !sourceUrl || !(error instanceof ApiError && error.status === 403),
        });
      }
    } finally {
      if (!abort.signal.aborted) setOpening(false);
    }
  }
  const linkUrl = linkRequest?.url;
  const linkSequence = linkRequest?.sequence;
  const openRequestedLink = useEffectEvent((target: LocalPreviewTarget, url: string) => {
    void open(target, url);
  });
  useEffect(() => {
    if (!linkUrl) return;
    const target = transcriptTarget(linkUrl);
    if (!target) return;
    pending.current?.abort();
    // Do not ask for a ticket during StrictMode's discarded effect setup.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) openRequestedLink(target, linkUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [linkUrl, linkSequence]);
  function back() {
    pending.current?.abort();
    setSelected(undefined);
    setTicket(undefined);
    setFailure(undefined);
    setOpening(false);
  }
  if (selected) {
    const { target, sourceUrl } = selected;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1">
          <Button
            variant="ghost"
            size="icon"
            className={ICON_BUTTON}
            aria-label={copy.back}
            title={copy.back}
            onClick={back}
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
          {sourceUrl && failure ? (
            <RefusedAddress url={sourceUrl} copy={copy} />
          ) : (
            <span
              className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
              title={target.url}
            >
              {localPreviewLabel(target)}
            </span>
          )}
          {ticket && (
            <a
              href={ticket.url}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({
                variant: "ghost",
                size: "icon",
                surface: "web",
                className: ICON_BUTTON,
              })}
              aria-label={copy.newTab}
              title={copy.newTab}
            >
              <ExternalLink className="size-4" aria-hidden="true" />
            </a>
          )}
        </div>
        {ticket ? (
          <LivePreviewFrame
            key={ticket.url}
            title={copy.frame}
            url={ticket.url}
            openingLabel={copy.opening}
            timeoutHint={copy.blank}
            retryLabel={copy.reload}
            onRetry={() => void open(target, sourceUrl)}
          />
        ) : (
          <div className="min-h-0 flex-1 p-4">
            {opening && <LoadingSkeleton label={copy.opening} layout="code" rows={5} />}
            {failure && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="break-words text-sm text-destructive-text">
                  {failure.text}
                </p>
                {failure.retryable && (
                  <Button variant="outline" size="sm" onClick={() => void open(target, sourceUrl)}>
                    {copy.reload}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <LivePreviewPicker
      locale={locale}
      surface="web"
      page={page}
      live={live}
      address={address}
      invalid={invalid}
      onAddressChange={setAddress}
      onInvalidChange={setInvalid}
      onOpen={open}
    />
  );
}
