import { useEffect, useRef, type ReactNode } from "react";
import type { Tag } from "@sciretriever/contracts";

/** The group of tags not in the vocabulary (Zotero's, a person's own). */
export const FREE_TAGS = "未收入词表的标签";
const groupOf = (t: Tag) =>
  t.controlled ? (t.category ?? "未分类") : FREE_TAGS;
/** The list's groups: the vocabulary's categories, the free tags last. */
export function groups(vocabulary: readonly Tag[]) {
  const names = [...new Set(vocabulary.map(groupOf))];
  return [
    ...names.filter((g) => g !== FREE_TAGS),
    ...names.filter((g) => g === FREE_TAGS),
  ];
}
/** Top-level tags of a group, each followed by its children; orphans last. */
export function ordered(vocabulary: readonly Tag[], group: string) {
  const inGroup = vocabulary.filter((t) => groupOf(t) === group);
  const ids = new Set(vocabulary.map((t) => t.tag_id));
  return [
    ...inGroup
      .filter((t) => !t.parent_id)
      .flatMap((t) => [
        { tag: t, depth: 0 },
        ...vocabulary
          .filter((c) => c.parent_id === t.tag_id)
          .map((c) => ({ tag: c, depth: 1 })),
      ]),
    ...inGroup
      .filter((t) => t.parent_id && !ids.has(t.parent_id))
      .map((t) => ({ tag: t, depth: 1 })),
  ];
}
/**
 * An opened tag's card under its row. It comes into view once the tag is
 * read (2-B25); the page scrolls only when the card is not in sight already.
 */
export function TagCard({
  shown,
  children,
}: {
  /** The tag whose details are read; the card scrolls when it changes. */
  shown: string | undefined;
  children: ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!shown) return;
    card.current?.scrollIntoView({
      block: "nearest",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  }, [shown]);
  return (
    <section ref={card} aria-label="标签详情">
      {children}
    </section>
  );
}
