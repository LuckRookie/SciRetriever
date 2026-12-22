import type {
  LibraryMatchCounts,
  LibraryMatchLocation,
  LibraryQuery,
} from "@sciretriever/contracts";
import { useRef } from "react";
import { SegmentedControl } from "../../components/index.js";
import { libraryCount } from "../../data/library.js";
import { navigate } from "../../data/url.js";
import "./evidence.css";

const PLACES = [
  ["all", "不限"],
  ["bibliography", "书目与摘要"],
  ["passage", "正文"],
  ["result", "加工结果"],
] as const satisfies readonly (readonly [LibraryMatchLocation, string])[];
/**
 * The place a search is narrowed to, in words, wherever a query is said; none
 * for everywhere. Words that name no place are looked for in the
 * bibliographies (`match_in`), 最近删除's always.
 */
export const matchPlaceLabel = ({ text, deleted, match_in }: LibraryQuery) =>
  text && !deleted && match_in !== "all"
    ? PLACES.find(([place]) => place === (match_in ?? "bibliography"))![1]
    : undefined;

/**
 * Where the words are found (page specs “搜索结果”), with how many papers
 * each place has. Kept in the address, one step back for each choice; other
 * words start from everywhere again.
 */
export function MatchLocation({
  query,
  places: read,
}: {
  query: LibraryQuery;
  /** What this search's counts say; none while they are read. */
  places: LibraryMatchCounts | undefined;
}) {
  const value = query.match_in ?? "bibliography";
  // The numbers are the same for every place, so choosing one keeps them;
  // those of other words or conditions are not shown, only which places
  // there were, so that nothing moves until the new ones are read.
  const last = useRef<{ places: LibraryMatchCounts; query: LibraryQuery }>(
    null,
  );
  if (read) last.current = { places: read, query };
  const same = (a: LibraryQuery) =>
    JSON.stringify({ ...a, match_in: null }) ===
    JSON.stringify({ ...query, match_in: null });
  const places = last.current?.places,
    current = !!last.current && same(last.current.query);
  return (
    <div className="match-location">
      <SegmentedControl
        label="命中位置"
        value={value}
        onChange={(place) =>
          navigate({ query: JSON.stringify({ ...query, match_in: place }) })
        }
        items={PLACES.filter(
          ([place]) =>
            place !== "result" ||
            value === place ||
            (places?.result.total_count ?? 0) > 0,
        ).map(([id, name]) => {
          const found = places?.[id];
          // An index that could not be read has no number, not none.
          const number =
            found && current && !found.match_index_unavailable
              ? libraryCount(found.total_count, {
                  truncated: !!found.count_truncated,
                  incomplete: !!found.scan_incomplete,
                })
              : "";
          return {
            id,
            label:
              id === "all" ? (
                name
              ) : (
                <>
                  {name} <span className="filter-count">{number}</span>
                </>
              ),
            // Zero that may only be “not found yet” can still be chosen.
            disabled:
              id !== "all" &&
              id !== value &&
              current &&
              found?.total_count === 0 &&
              !found.scan_incomplete,
          };
        })}
      />
    </div>
  );
}
