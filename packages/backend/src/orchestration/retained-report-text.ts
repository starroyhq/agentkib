import type { Lead } from "../orchestration-registry";

const MAX_RETAINED_REPORTS = 32;
const MAX_RETAINED_REPORT_BYTES = 512_000;

/** Keep whole report bodies. The independent journal carries their disposition. */
export function retainReportTexts(lead: Lead, texts: string[]): void {
  const archive = (lead.legacyUnconfirmedReports ??= []);
  const recent = archive.concat(texts).slice(-MAX_RETAINED_REPORTS);
  let bytes = 0;
  let first = recent.length;
  while (first > 0) {
    bytes += Buffer.byteLength(recent[first - 1]!);
    if (bytes > MAX_RETAINED_REPORT_BYTES) break;
    first--;
  }
  archive.splice(0, archive.length, ...recent.slice(first));
}
