/**
 * 把 agent 写出的一个文件引用整理成路径：`file://` 地址转成本机路径，去掉行列号后缀
 * （`:12`、`:12:3`、`#L12C3-L20`）和开头的 `./`。网址、其他协议和页内锚点返回 undefined。
 */
export function fileReferencePath(
  reference: string,
  fromFileUrl?: (url: string) => string,
): string | undefined {
  let path = reference.trim();
  if (path.startsWith("<") && path.endsWith(">")) path = path.slice(1, -1).trim();
  path = withoutLocation(path);
  if (/^file:/i.test(path)) {
    try {
      if (new URL(path).protocol !== "file:") return undefined;
      path = fromFileUrl?.(path) ?? path;
    } catch {
      return undefined;
    }
  } else if (SCHEME.test(path)) return undefined;
  path = path.replace(/^(?:\.\/)+/, "");
  return path && !path.startsWith("#") && !path.startsWith("?") ? path : undefined;
}

/**
 * 行内代码像不像文件路径。只决定要不要把它当作候选：判断错了顶多多查一次或少一个链接，
 * 能否读取仍由主机按授权根目录逐个校验。带 `/` 的要有扩展名或常见的无扩展名文件名；
 * 不带 `/` 的只认常见扩展名，免得把版本号、域名和模型名当成文件。
 * 隐藏目录和 node_modules 里的文件主机不提供预览，这里也不收。
 */
export function looksLikeFilePath(text: string): boolean {
  if (/^file:\/\//i.test(text)) return true;
  const path = withoutLocation(text).replace(/^(?:\.\/)+/, "");
  if (
    !path ||
    path.length > 1024 ||
    /[\s*?<>|"'(){}$=;,`\\]/.test(path) ||
    /^[-~@]/.test(path) ||
    SCHEME.test(path)
  )
    return false;
  const parts = path.split("/");
  const name = parts.at(-1)!;
  if (
    !name ||
    parts.some(
      (part, index) =>
        (!part && index > 0) ||
        (part.startsWith(".") && part !== "." && part !== "..") ||
        part === "node_modules",
    )
  )
    return false;
  if (FILE_NAMES.has(name)) return true;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const extension = name.slice(dot + 1).toLowerCase();
  if (parts.length > 1) return /^[a-z0-9]{1,10}$/.test(extension) && /[a-z]/.test(extension);
  // `console.log`、`res.json` 这类是代码，不是文件。
  return FILE_EXTENSIONS.has(extension) && !CODE_RECEIVERS.has(name.slice(0, dot).toLowerCase());
}

// 至少两个字符，Windows 盘符（`C:`）不算协议。
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
const FILE_NAMES = new Set(
  "Makefile Dockerfile Containerfile Justfile Procfile Gemfile Rakefile Podfile Brewfile Vagrantfile LICENSE LICENCE README CHANGELOG NOTICE AUTHORS".split(
    " ",
  ),
);
const FILE_EXTENSIONS = new Set(
  [
    // 文档与数据
    "md markdown mdx txt log rst adoc json jsonl ndjson csv tsv xml yaml yml toml ini cfg conf",
    "sql graphql proto lock patch diff plist arb",
    // 网页与代码
    "html htm css scss sass less svg vue svelte astro js mjs cjs jsx ts mts cts tsx",
    "py ipynb rb go rs java kt kts swift m mm c h cc cpp hpp cs php lua dart scala",
    "ex exs erl hs clj r jl pl sh bash zsh fish ps1 bat gradle",
    // 图片与音视频
    "png jpg jpeg gif webp avif bmp ico heic tif tiff",
    "mp4 m4v mov webm mkv avi mp3 m4a aac wav ogg flac opus",
    // 办公文档
    "pdf doc docx xls xlsx ppt pptx numbers pages rtf odt ods odp epub",
  ]
    .join(" ")
    .split(" "),
);
const CODE_RECEIVERS = new Set(
  "console res req response request this self window document process logger json math object array promise".split(
    " ",
  ),
);

const HASH_LOCATION = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/;
const COLON_LOCATION = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/;

export interface FileReferenceLines {
  start: number;
  end: number;
}

/** Editor-style source positions are display hints, independent of file authorization. */
export function fileReferenceLines(reference: string): FileReferenceLines | undefined {
  const path = reference
    .trim()
    .replace(/^<(.*)>$/, "$1")
    .trim();
  const match = HASH_LOCATION.exec(path) ?? COLON_LOCATION.exec(path);
  if (!match) return;
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  if (start > 0 && Number.isSafeInteger(start) && end >= start && Number.isSafeInteger(end))
    return { start, end };
}

function withoutLocation(path: string) {
  return path.replace(HASH_LOCATION, "").replace(COLON_LOCATION, "");
}
