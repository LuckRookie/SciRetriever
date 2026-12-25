/**
 * The theme's motion values, read from the page's custom properties. Each is
 * read once: reading it in the middle of a switch would restyle the page
 * early.
 */
const tokens = new Map<string, string>();
function token(name: string) {
  let value = tokens.get(name);
  if (value === undefined) {
    value = getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    if (value) tokens.set(name, value);
  }
  return value;
}
/** Reads the values the reader animates with before the first switch. */
export function readMotionTokens() {
  for (const name of [
    "--dur-1",
    "--dur-2",
    "--dur-3",
    "--ease-in",
    "--ease-out",
  ])
    token(name);
}
/** A duration token in ms. */
export function duration(name: string, fallback: number): number {
  const value = token(name),
    n = Number.parseFloat(value);
  if (!Number.isFinite(n)) return fallback;
  return value.endsWith("ms") ? n : value.endsWith("s") ? n * 1000 : n;
}
export const easing = (name: string, fallback: string) =>
  token(name) || fallback;
