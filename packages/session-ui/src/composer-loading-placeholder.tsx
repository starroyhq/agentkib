const widths = { model: "w-16", permission: "w-24 @max-[28rem]:w-8", usage: "w-8" };

export function ComposerLoadingPlaceholder({ control }: { control: keyof typeof widths }) {
  return (
    <span
      className={`inline-flex h-8 shrink-0 items-center px-2 pointer-coarse:h-11 ${widths[control]}`}
      aria-hidden="true"
    >
      <span
        data-slot="skeleton"
        data-composer-loading={control}
        className="h-3 w-full animate-pulse rounded-md bg-muted motion-reduce:animate-none"
      />
    </span>
  );
}
