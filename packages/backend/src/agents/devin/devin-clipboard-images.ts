const clipboardImagePath =
  /^(?:[a-z]:)?\/(?:[^/]+\/)*devin-pasted-images\/[^/]+\.(?:png|jpe?g|webp|gif)$/i;

/** Display Devin's leading clipboard annotations without treating a text path as an attachment. */
export function devinClipboardImageText(content: string, renderedImages: number): string {
  if (!content.startsWith("[Image ")) return content;

  const marker = /\[Image ([1-9]\d*): ([^\]\r\n]+)\]([ \t]*(?:\r?\n[ \t]*)*)/y;
  const labels: string[] = [];
  let end = 0;
  let separator = "";
  for (let match = marker.exec(content); match; match = marker.exec(content)) {
    if (!clipboardImagePath.test(match[2]!.replaceAll("\\", "/"))) return content;
    labels.push(`[Image ${match[1]}]`);
    end = marker.lastIndex;
    separator = match[3]!;
  }
  if (!labels.length) return content;
  const caption = content.slice(end).trim();
  if (caption && !separator.includes("\n")) return content;
  // Keep the short labels when the visible image list cannot account for all markers.
  return labels.length === renderedImages
    ? caption
    : [labels.join(" "), caption].filter(Boolean).join("\n\n");
}
