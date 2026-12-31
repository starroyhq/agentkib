export type LeadResumeClockSample = Readonly<{ wall: number; monotonic: number }>;

export function sampleLeadResumeClock(): LeadResumeClockSample {
  const monotonic = performance.now();
  return { wall: Date.now(), monotonic };
}
