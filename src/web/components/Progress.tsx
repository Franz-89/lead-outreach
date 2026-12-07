/** A progress bar. Without a total it shows activity only. */
export function Progress({ value, max, label }: { value: number; max?: number; label: string }) {
  const known = max !== undefined && max > 0;
  const pct = known ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <div
      className={`progress${known ? '' : ' progress-indeterminate'}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={known ? max : undefined}
      aria-valuenow={known ? value : undefined}
    >
      <span style={known ? { width: `${pct}%` } : undefined} />
    </div>
  );
}
