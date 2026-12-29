import type { PageRange } from "./arguments.js";
import { pageName, type Target } from "./material.js";
import type { TextUnit } from "../../proofread/pdf-page-text.js";

/** What one answer gives of what was asked for: whole pages where it can. */
export interface Portion<T extends TextUnit = TextUnit> {
  readonly chosen: readonly T[];
  /** The first unit left out within a page that is too long by itself. */
  readonly left: Pick<TextUnit, "page" | "start"> | undefined;
  /** Both absent in a text without pages. */
  readonly asked?: PageRange;
  readonly given?: PageRange;
  /** The whole pages that are still to come. */
  readonly rest?: PageRange;
}
/** The units reach up to page `read`; a continuation begins with its own page. */
export function portionOf<T extends TextUnit>(
  wanted: PageRange | undefined,
  count: number | null,
  units: readonly T[],
  size: (unit: T) => number,
  limit: number,
  { continued = false, read = Infinity } = {},
): Portion<T> {
  // Unless pages were named, all of a text that has them.
  const pages =
      wanted ?? (count && units[0]?.page ? { from: 1, to: count } : undefined),
    from = Math.max(pages?.from ?? 0, continued ? (units[0]?.page ?? 0) : 0),
    // A paragraph may begin on the page before.
    at = (unit: T) => Math.max(unit.page ?? 0, from);
  let total = 0,
    last = -1;
  for (const page of new Set(units.map(at).sort((a, b) => a - b))) {
    const bytes = units.reduce((n, u) => (at(u) === page ? n + size(u) : n), 0);
    if (last >= 0 && total + bytes > limit) break;
    total += bytes;
    last = page;
  }
  let room = limit;
  const whole = units.filter((unit) => at(unit) <= last),
    n =
      total > limit
        ? whole.findIndex((unit) => (room -= size(unit)) < 0) || 1
        : whole.length,
    chosen = whole.slice(0, n),
    left = whole[n];
  if (!pages) return { chosen, left };
  const to = Math.min(pages.to, count ?? pages.to),
    end = left || whole.length < units.length ? last : Math.min(read, to);
  return {
    chosen,
    left,
    asked: { from: pages.from, to },
    given: { from, to: end },
    ...(end < to ? { rest: { from: end + 1, to } } : {}),
  };
}
/** The pages given, and those asked for where they are not the same. */
export function portionName(
  { asked, given, left }: Portion,
  { section }: Target,
): string {
  const part = left ? "的一部分" : "";
  if (!asked || !given) return part || !section ? `整篇${part}` : "";
  if (!left && pageName(given) === pageName(asked))
    return section ? "" : pageName(asked);
  return `${pageName(given)}${part}（要的是${pageName(asked)}）`;
}
