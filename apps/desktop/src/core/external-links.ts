type LinkActivation = Pick<
  MouseEvent,
  "button" | "defaultPrevented" | "isTrusted" | "preventDefault" | "target" | "type"
>;

export function openActivatedExternalLink(
  event: LinkActivation,
  open: (url: string) => Promise<void>,
): void {
  if (
    !event.isTrusted ||
    event.defaultPrevented ||
    (event.type === "click" ? event.button !== 0 : event.button !== 1) ||
    !(event.target instanceof Element)
  )
    return;

  const link = event.target.closest<HTMLAnchorElement>('a[target="_blank"][href]:not([download])');
  if (!link) return;
  const url = URL.parse(link.getAttribute("href") ?? "");
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return;

  event.preventDefault();
  void open(url.href).catch(() => undefined);
}
