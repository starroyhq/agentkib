import { Popover } from "@base-ui/react/popover";
import { FileText } from "lucide-react";
import type { InteractionLocale } from "../../interaction-model";
import { useClipboardFeedback } from "../../message-actions";
import { useSessionPlatform } from "../../session-platform";

export type WriterLockDraft = { text: string; items: readonly string[] };

const draftCopy = {
  "zh-CN": { saved: "草稿已保留", copy: "复制", copied: "已复制", failed: "复制失败" },
  "zh-Hant": { saved: "草稿已保留", copy: "複製", copied: "已複製", failed: "複製失敗" },
  "ja-JP": {
    saved: "下書き保持中",
    copy: "コピー",
    copied: "コピーしました",
    failed: "コピー失敗",
  },
  "en-US": { saved: "Draft saved", copy: "Copy", copied: "Copied", failed: "Copy failed" },
};

export function WriterLockDraftChip({
  draft,
  locale,
}: {
  draft: WriterLockDraft;
  locale: InteractionLocale;
}) {
  const {
    components: { Button },
  } = useSessionPlatform();
  const { feedback, copyText } = useClipboardFeedback();
  const hasText = !!draft.text.trim();
  if (!hasText && draft.items.length === 0) return null;
  const copy = draftCopy[locale];
  return (
    <Popover.Root>
      <Popover.Trigger className="inline-flex shrink-0 items-center gap-1 rounded-full border border-blue-500/45 bg-blue-500/10 px-2 py-1 text-[11px] leading-none text-blue-800 hover:bg-blue-500/15 focus-visible:outline-ring dark:text-blue-200">
        <FileText aria-hidden="true" className="size-3" />
        {copy.saved}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={6} className="z-[90]">
          <Popover.Popup
            aria-label={copy.saved}
            className="flex w-80 max-w-[var(--available-width)] items-start gap-2 rounded-xl border border-border bg-popover p-2 text-xs text-popover-foreground shadow-lg"
          >
            <div
              className="max-h-[140px] min-w-0 flex-1 overflow-y-auto overscroll-contain p-1 whitespace-pre-wrap [overflow-wrap:anywhere]"
              tabIndex={0}
            >
              {hasText && draft.text}
              {draft.items.length > 0 && (
                <ul className={hasText ? "mt-2" : undefined}>
                  {draft.items.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              )}
            </div>
            {hasText && typeof navigator.clipboard?.writeText === "function" && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void copyText(draft.text)}
              >
                <span aria-live="polite">{feedback ? copy[feedback] : copy.copy}</span>
              </Button>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
