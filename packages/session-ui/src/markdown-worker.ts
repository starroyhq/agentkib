import type { MarkdownWorkerReply, MarkdownWorkerRequest } from "./markdown-content";
import { parseMarkdownTree, type ParsedMarkdown } from "./markdown-parse";

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<MarkdownWorkerRequest>) => void) | null;
  postMessage: (reply: MarkdownWorkerReply) => void;
};

scope.onmessage = ({ data: { id, text, literal } }) => {
  let value: ParsedMarkdown | null = null;
  try {
    value = parseMarkdownTree(text, literal);
  } catch {
    // The client keeps its existing plain body when parsing fails.
  }
  scope.postMessage({ id, value });
};
