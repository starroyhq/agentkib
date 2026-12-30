import { ChevronRight, FileText } from "lucide-react";
import { useMemo, useState, type CSSProperties } from "react";
import type { WorkspaceDiff } from "@agentkib/web-client";
import type { artifactCopy } from "./artifact-copy";

type DiffRow = {
  text: string;
  oldLine?: number;
  newLine?: number;
  kind?: "add" | "remove" | "hunk";
};
type DiffFile = { path: string; rows: DiffRow[]; added: number; removed: number };

function splitDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldLine: number | undefined;
  let newLine: number | undefined;
  for (const text of patch.replace(/\n$/, "").split("\n")) {
    if (text.startsWith("diff --git ")) {
      file = { path: text.slice(11), rows: [], added: 0, removed: 0 };
      files.push(file);
      oldLine = newLine = undefined;
    }
    if (!file) {
      file = { path: "", rows: [], added: 0, removed: 0 };
      files.push(file);
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      file.rows.push({ text, kind: "hunk" });
      continue;
    }
    if (oldLine === undefined || newLine === undefined) {
      const path = /^(?:\+\+\+ b\/|--- a\/|rename to )(.+)$/.exec(text)?.[1];
      if (path) file.path = path.split("\t")[0];
      file.rows.push({ text });
      continue;
    }
    if (text.startsWith("+")) {
      file.rows.push({ text, newLine: newLine++, kind: "add" });
      file.added++;
    } else if (text.startsWith("-")) {
      file.rows.push({ text, oldLine: oldLine++, kind: "remove" });
      file.removed++;
    } else if (text.startsWith(" ")) {
      file.rows.push({ text, oldLine: oldLine++, newLine: newLine++ });
    } else file.rows.push({ text });
  }
  return files;
}

export function ArtifactDiff({
  diff,
  copy,
}: {
  diff: WorkspaceDiff;
  copy: ReturnType<typeof artifactCopy>;
}) {
  const files = useMemo(() => (diff.patch ? splitDiff(diff.patch) : []), [diff.patch]);
  const [selection, setSelection] = useState<{ diff: WorkspaceDiff; index: number }>();
  const current = selection?.diff === diff ? selection.index : 0;
  return (
    <div className="space-y-2">
      {(diff.binary || diff.submodule || diff.encoding_lossy || diff.truncated) && (
        <p className="text-xs text-muted-foreground">{copy.partial}</p>
      )}
      {!files.length ? (
        <p className="text-sm">{copy.noChanges}</p>
      ) : (
        <section
          className="artifact-diff-grid min-w-0"
          style={{ "--artifact-diff-rows": files.length } as CSSProperties}
          aria-label={copy.diff}
        >
          {files.map(({ path, rows, added, removed }, index) => {
            const expanded = current === index;
            const label = path || copy.diff;
            return (
              <div key={index} className="contents">
                <button
                  type="button"
                  aria-expanded={expanded}
                  title={label}
                  onClick={() => setSelection({ diff, index: expanded ? -1 : index })}
                  className="flex h-[34px] min-w-0 w-full items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <ChevronRight
                    className={expanded ? "size-3.5 shrink-0 rotate-90" : "size-3.5 shrink-0"}
                    aria-hidden="true"
                  />
                  <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="shrink-0 font-mono tabular-nums">
                    <span className="text-status-completed-text">+{added}</span>{" "}
                    <span className="text-destructive-text">−{removed}</span>
                  </span>
                </button>
                {expanded && (
                  <div
                    className="artifact-diff-detail min-w-0 overflow-hidden rounded-lg border"
                    aria-label={label}
                  >
                    <div
                      className="artifact-diff-filename truncate border-b bg-muted px-3 py-2 text-xs font-medium"
                      title={label}
                    >
                      {label}
                    </div>
                    <pre className="max-w-full overflow-x-auto py-2 font-mono text-xs leading-relaxed">
                      {rows.map(({ kind, text, oldLine, newLine }, row) => (
                        <span
                          key={row}
                          className="artifact-diff-line flex min-w-max"
                          data-kind={kind}
                        >
                          <span
                            aria-hidden="true"
                            className="w-10 shrink-0 select-none px-1 text-right text-muted-foreground"
                          >
                            {oldLine}
                          </span>
                          <span
                            aria-hidden="true"
                            className="w-10 shrink-0 select-none px-1 text-right text-muted-foreground"
                          >
                            {newLine}
                          </span>
                          <span className="px-2">
                            {text}
                            {"\n"}
                          </span>
                        </span>
                      ))}
                    </pre>
                  </div>
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
