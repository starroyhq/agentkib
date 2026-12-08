import { fileURLToPath } from "node:url";
import { fileReferencePath, looksLikeFilePath } from "@agentkib/conversation-state";

/**
 * 从 agent 输出的 markdown 中提取链接和图片的目标地址，用于在会话里找出可预览的产物。
 *
 * runtime 的会话事件只有纯文本 content，没有结构化的链接字段，所以只能解析 markdown。
 * 这里不追求完整的 CommonMark：只处理 `[text](target)`、`![alt](target)`、`<target>`
 * 形式的尖括号目标、可选标题，以及目标里一层成对的括号。代码块和行内代码中的内容会被
 * 跳过，避免把示例代码里的路径当成产物。返回值只是候选，调用方仍需按授权范围逐个校验。
 */
export function markdownLinkTargets(content: string): string[] {
  return [...prose(content).matchAll(LINK)].flatMap((match) => {
    const target = match[1] ?? match[2];
    return target ? [target] : [];
  });
}

/**
 * 回复里提到的文件：Markdown 链接的本地目标，加上行内代码里像文件路径的文字。
 *
 * Codex 习惯写 `[app.py](/abs/app.py:12)`，Claude Code 多用行内代码写 `src/app.py:12`，
 * 所以两种都收。候选按在正文里出现的顺序排列，经 fileReferencePath 整理后去重。
 * 围栏代码块里的内容不收：那多是示例或命令输出。
 */
export function fileReferenceTargets(content: string): string[] {
  const found: { index: number; target: string }[] = [];
  const links = [...prose(content).matchAll(LINK)];
  for (const match of links) {
    const target = match[1] ?? match[2];
    if (target) found.push({ index: match.index, target });
  }
  // prose() 把行内代码换成等长空格，两份文本的位置一一对应。
  // 链接文字里的行内代码（`[`a.md`](out/a.md)`）以链接目标为准，不单独算。
  for (const match of withoutFences(content).matchAll(CODE_SPAN)) {
    const code = match[2]!.trim();
    const inLink = links.some(
      (link) => match.index >= link.index && match.index < link.index + link[0].length,
    );
    if (!inLink && looksLikeFilePath(code)) found.push({ index: match.index, target: code });
  }
  return [
    ...new Set(
      found
        .sort((left, right) => left.index - right.index)
        .flatMap(({ target }) => fileReferencePath(target, fileURLToPath) ?? []),
    ),
  ];
}

// 目标允许一层成对括号，例如 `report(1).png`；标题支持双引号、单引号和括号三种写法。
const LINK =
  /!?\[(?:[^\]\\]|\\.)*\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()\\]|\\.|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
// 成对的等长反引号；内容里不能有反引号或换行，路径本来也不会有。
const CODE_SPAN = /(?<!`)(`+)(?!`)([^`\n]+?)\1(?!`)/g;
/** 去掉围栏代码块，只保留其余各行。 */
function withoutFences(content: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of content.split("\n")) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      // 只有同种字符、长度不短于开头的围栏才能闭合代码块。
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    } else if (marker) fence = marker;
    else lines.push(line);
  }
  return lines.join("\n");
}

/** 去掉围栏代码块和行内代码，只保留正文。行内代码换成等长空格，位置不变。 */
function prose(content: string): string {
  return withoutFences(content).replace(/(`+)[^`]*?\1/g, (code) => " ".repeat(code.length));
}
