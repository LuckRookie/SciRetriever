import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { parseTag, parseTagListItem } from "@sciretriever/contracts";
import { SuggestField } from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { record } from "../../data/wire.js";

/**
 * “标签（包含下级）” in the library's conditions (2-B24): the vocabulary as
 * the tag page reads it (`features/tags/Tags.tsx`), searched by name and
 * synonym on the service and read 100 at a time as the list scrolls, so
 * every tag can be found however many there are. It shares that page's
 * query, and so its cache.
 */
export function TagFilterField({
  value,
  onChange,
}: {
  /** The tag in force, or "" for none. */
  value: string;
  onChange: (value: string) => void;
}) {
  const api = useApi();
  const [text, setText] = useState("");
  // The service is asked once typing settles.
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);
  const vocabulary = useInfiniteQuery({
    queryKey: ["tags", "vocabulary", search],
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) =>
      record(
        await archiveQuery(
          api,
          "tags",
          {
            operation: "list",
            request: {
              query: search,
              limit: 100,
              offset: pageParam,
              status: "active",
            },
          },
          signal,
        ),
        "tags",
      ),
    getNextPageParam: (p) =>
      typeof p.next_offset === "number" ? p.next_offset : undefined,
  });
  const listed =
    vocabulary.data?.pages.flatMap((p) => rows(p).map(parseTagListItem)) ?? [];
  const options = listed.map((t) => ({
    value: t.tag_id,
    label: t.name_zh || t.name_en,
  }));
  // The tag in force keeps its name when the list read does not hold it.
  const missing = !!value && !options.some((o) => o.value === value);
  const chosen = useQuery({
    queryKey: ["tags", "filter-name", value],
    enabled: missing,
    queryFn: async ({ signal }) => {
      const tag = parseTag(
        record(
          await archiveQuery(
            api,
            "tags",
            { operation: "show", request: { tag_id: value } },
            signal,
          ),
          "tag",
        ).tag,
      );
      return tag.name_zh || tag.name_en;
    },
  });
  const suggestions =
    missing && chosen.data
      ? [{ value, label: chosen.data }, ...options]
      : options;
  return (
    <SuggestField
      label="标签（包含下级）"
      placeholder="不限标签，输入名称查找"
      text={text}
      onTextChange={setText}
      selected={value}
      onSelect={onChange}
      suggestions={suggestions}
      {...(vocabulary.hasNextPage
        ? {
            more: {
              load: () => void vocabulary.fetchNextPage(),
              loading: vocabulary.isFetchingNextPage,
            },
          }
        : {})}
    />
  );
}
