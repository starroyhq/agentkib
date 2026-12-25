import "./compaction-visibility.css";

export function ContextUsageRing({
  percent,
  unavailable = false,
  compacting = false,
}: {
  percent?: number;
  unavailable?: boolean;
  compacting?: boolean;
}) {
  return (
    <svg
      data-slot="context-usage-ring"
      data-compacting={compacting ? "true" : undefined}
      className="size-4"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="7.5" opacity="0.25" />
      {compacting && (
        <path
          data-slot="context-usage-compacting-arc"
          d="M10 2.5A7.5 7.5 0 1 1 2.5 10"
          strokeLinecap="round"
          opacity="1"
        />
      )}
      {!compacting && !unavailable && percent === undefined && (
        <path d="M7.5 10h5" strokeLinecap="round" strokeWidth="2" opacity="0.5" />
      )}
      {!compacting && percent !== undefined && percent > 0 && (
        <circle
          cx="10"
          cy="10"
          r="7.5"
          pathLength="100"
          strokeDasharray={`${percent} 100`}
          transform="rotate(-90 10 10)"
          opacity="1"
        />
      )}
    </svg>
  );
}
