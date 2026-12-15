import type { ReportPart } from "../report-delivery";
import { workerTurnCompleted } from "../worker-turn-reply";

export const MAX_REPORT_BYTES = 16_000;

export function reportIsUrgent(part: ReportPart): boolean {
  return (
    part.urgent ??
    !(part.meta?.kind === "turn-ended" && workerTurnCompleted(part.meta.outcome ?? ""))
  );
}

/** Keep a combined report within the message limit, even with several long Worker replies. */
export function joinReports(
  reports: string[],
  urgent: (index: number) => boolean = () => false,
): string {
  const full = reports.join("\n\n");
  if (Buffer.byteLength(full) <= MAX_REPORT_BYTES) return full;
  const note = "Some report details were omitted. Use worker_list and worker_read for more.";
  const lines: string[] = [];
  let bytes = Buffer.byteLength(note);
  for (const report of reports) {
    const header = report.split("\n", 1)[0]!;
    const size = Buffer.byteLength(header) + 2;
    if (bytes + size > MAX_REPORT_BYTES) break;
    bytes += size;
    lines.push(header);
  }
  // Keep the headers in chronological order, reserving room for urgent details first.
  const detailsOrder = [...lines.keys()].sort((a, b) => Number(urgent(b)) - Number(urgent(a)));
  for (const index of detailsOrder) {
    const report = reports[index]!;
    const details = Buffer.byteLength(report) - Buffer.byteLength(lines[index]!);
    if (bytes + details <= MAX_REPORT_BYTES) {
      lines[index] = report;
      bytes += details;
    }
  }
  return [...lines, note].join("\n\n");
}
