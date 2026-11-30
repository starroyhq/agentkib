import Markdown, { type Options } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { MAX_MARKDOWN_AST_NODES, MAX_MARKDOWN_NESTING_DEPTH } from "./markdown-guard";

type Position = { start: { offset?: number }; end: { offset?: number } };
type Node = {
  type: string;
  tagName?: string;
  value?: string;
  children?: Node[];
  position?: Position;
  properties?: Record<string, unknown>;
  data?: { hName?: string; hProperties?: Record<string, unknown> };
};
type Tree = Node & { type: "root"; children: Node[] };

export type ParsedMarkdown = { tree: Tree; weight: number };

const MAX_BLOCK_NODES = 6_000;
const MAX_TREE_DEPTH = MAX_MARKDOWN_NESTING_DEPTH * 2;
const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);
const plainProperties = {
  dataMarkdownPlainText: "",
  className: ["whitespace-pre-wrap", "break-words"],
};
const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      "dataMarkdownPlainText",
      ["className", "whitespace-pre-wrap", "break-words"],
    ],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "file"],
  },
};

function sourceText(node: Node, source: string): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined) return source.slice(start, end);
  const stack = [node];
  const text: string[] = [];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.value) text.push(current.value);
    for (let i = (current.children?.length ?? 0) - 1; i >= 0; i--) stack.push(current.children![i]);
  }
  return text.join("");
}

function plainBlock(value: string, position: Position | undefined, html: boolean): Node {
  const children = [{ type: "text", value }];
  return html
    ? { type: "element", tagName: "div", properties: plainProperties, children, position }
    : {
        type: "paragraph",
        data: { hName: "div", hProperties: plainProperties },
        children,
        position,
      };
}

function boundedBlock(node: Node, html: boolean, literal: boolean) {
  const stack = [{ node, depth: 0, nested: 0 }];
  let count = 0;
  while (stack.length) {
    const { node: current, depth, nested } = stack.pop()!;
    if (depth > MAX_TREE_DEPTH || nested > MAX_MARKDOWN_NESTING_DEPTH) return;
    count++;
    // GFM pads ragged rows to the header width when converting to HTML.
    if (!html && current.type === "table")
      count += (current.children?.length ?? 0) * (current.children?.[0]?.children?.length ?? 0);
    // Each literal newline in a single inline text node expands to a break and a text node.
    if (!html && literal && (current.type === "text" || current.type === "html")) {
      const value = current.value ?? "";
      for (let i = value.indexOf("\n"); i !== -1; i = value.indexOf("\n", i + 1)) {
        count += 2;
        if (count > MAX_BLOCK_NODES) return;
      }
    }
    if (count > MAX_BLOCK_NODES) return;
    const childNesting = nested + (html || !current.children || current.type === "list" ? 0 : 1);
    for (const child of current.children ?? [])
      stack.push({ node: child, depth: depth + 1, nested: childNesting });
  }
  return count;
}

function limitBlocks(tree: Tree, source: string, html: boolean, literal = false) {
  const children: Node[] = [];
  let count = 1;
  let coveredOffset = 0;
  for (const child of tree.children) {
    const size = boundedBlock(child, html, literal);
    // Reserve room for one plain tail even when a large file contains many small blocks.
    if (count + (size ?? 2) > MAX_MARKDOWN_AST_NODES - 2) {
      // Synthesized HTML whitespace has no position. Start the tail at the last
      // consumed source offset so it cannot hide the following Markdown.
      const start = child.position?.start.offset ?? coveredOffset;
      children.push(
        plainBlock(source.slice(start) || sourceText(child, source), child.position, html),
      );
      count += 2;
      break;
    }
    children.push(
      size === undefined ? plainBlock(sourceText(child, source), child.position, html) : child,
    );
    count += size ?? 2;
    coveredOffset = Math.max(coveredOffset, child.position?.end.offset ?? 0);
  }
  tree.children = children;
  return count;
}

/** Literal CLI output keeps HTML as text and preserves the source's newlines. */
function keepAsWritten(root: Tree): void {
  const pending: Node[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (!node.children || node.data?.hProperties === plainProperties) continue;
    node.children = node.children.flatMap((child): Node[] => {
      if (child.type === "html") {
        const text = { type: "text", value: child.value ?? "" };
        if (FLOW_PARENTS.has(node.type))
          return [{ type: "paragraph", children: [text], position: child.position }];
        child = text;
      }
      if (child.type !== "text" || !child.value?.includes("\n")) return [child];
      return child.value
        .split("\n")
        .flatMap((value, i) => [...(i === 0 ? [] : [{ type: "break" }]), { type: "text", value }]);
    });
    for (const child of node.children) if (child.children) pending.push(child);
  }
}

/** Parse, sanitize and measure the actual renderer tree. This function has no browser state. */
export function parseMarkdownTree(text: string, literal: boolean): ParsedMarkdown | null {
  let parsed: ParsedMarkdown | null = null;
  const prepare = () => (root: unknown) => {
    const tree = root as Tree;
    limitBlocks(tree, text, false, literal);
    if (literal) keepAsWritten(tree);
  };
  const capture = () => (root: unknown) => {
    const tree = root as Tree;
    const nodes = limitBlocks(tree, text, true);
    const stack: Node[] = [tree];
    let characters = 0;
    while (stack.length) {
      const item = stack.pop()!;
      delete item.position;
      delete item.data;
      characters += item.value?.length ?? 0;
      for (const value of Object.values(item.properties ?? {})) {
        if (typeof value === "string") characters += value.length;
      }
      if (item.children) for (const child of item.children) stack.push(child);
    }
    parsed = { tree, weight: nodes * 96 + characters * 2 };
    // ReactMarkdown has already performed the same parse and sanitize pipeline. JSX happens on
    // the renderer side, where links and code blocks can use the normal platform components.
    return { type: "root", children: [] };
  };
  try {
    Markdown({
      children: text,
      remarkPlugins: [remarkGfm, prepare],
      rehypePlugins: [[rehypeSanitize, sanitizeSchema], capture] as Options["rehypePlugins"],
    });
    return parsed;
  } catch {
    return null;
  }
}

export function reuseParsedMarkdownTree(tree: Tree): NonNullable<Options["rehypePlugins"]> {
  // Replace the empty input tree with the cached sanitized tree without parsing the source again.
  return [() => () => tree] as unknown as NonNullable<Options["rehypePlugins"]>;
}
