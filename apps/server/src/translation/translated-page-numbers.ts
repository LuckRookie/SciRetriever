export const round1 = (v: number): number => Math.round(v * 10) / 10;

export function median(values: readonly number[], fallback = 0): number {
  if (!values.length) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function modeNumber(values: readonly number[], fallback = 0): number {
  if (!values.length) return fallback;
  const counts = new Map<number, number>();
  for (const v of values) {
    const q = round1(v);
    counts.set(q, (counts.get(q) ?? 0) + 1);
  }
  let best = fallback;
  let bestCount = -1;
  for (const [val, cnt] of counts) {
    if (cnt > bestCount || (cnt === bestCount && val > best)) {
      bestCount = cnt;
      best = val;
    }
  }
  return best;
}
