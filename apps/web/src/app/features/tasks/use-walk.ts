import { useEffect, useRef } from "react";
import type { TaskPaper } from "@sciretriever/contracts";
import {
  useTargetOf,
  useTaskPapers,
  useTaskProcess,
} from "../../data/task-page.js";
import { navigate, useUrlState } from "../../data/url.js";

/** The paper shown: the address names it, else the one a link asked for, else the first. */
function useChosen(id: string, papers: readonly TaskPaper[]) {
  const { parameters } = useUrlState();
  const named = parameters.get("paper"),
    literature = parameters.get("focusLiterature");
  const target = useTargetOf(id, named ? null : literature);
  const waiting = !named && !!literature && target.isPending;
  const first = waiting
    ? null
    : (named ?? target.data ?? papers[0]?.target_id ?? null);
  // Kept in the address: the order of the list changes while the task runs.
  useEffect(() => {
    if (first && !named)
      navigate({ paper: first, focusLiterature: null }, { replace: true });
  }, [first, named]);
  return first;
}

type Papers = ReturnType<typeof useTaskPapers>;
const rowsOf = (data: Papers["data"]): readonly TaskPaper[] => [
  ...new Map(
    data?.pages.flatMap(({ items }) =>
      items.map((paper) => [paper.target_id, paper] as const),
    ),
  ).values(),
];
/** So many pages one press goes through to find the paper after the one shown. */
const PAGES_AHEAD = 20;

/**
 * The papers of a task and the one shown. That one may not be among those
 * loaded: far down the list, moved there while the task runs, or left out by
 * the filter. It is known by its own process then, and has its row after them.
 */
export function useWalk(id: string, running: boolean) {
  const only = useUrlState().parameters.get("papers") === "unsuccessful";
  const query = useTaskPapers(id, { unsuccessful: only, running });
  const loaded = rowsOf(query.data);
  const chosen = useChosen(id, loaded);
  const here = loaded.find((one) => one.target_id === chosen),
    own = useTaskProcess(id, chosen, false).data?.paper,
    paper = here ?? (own?.target_id === chosen ? own : undefined);
  const papers = here || !paper || !query.data ? loaded : [...loaded, paper];
  const select = (target: string) =>
    navigate({ paper: target, focusLiterature: null }, { replace: true });
  // The keys go on from the paper shown, once it is.
  const byKey = useRef(false),
    moving = useRef(false);
  useEffect(() => {
    if (!byKey.current || !chosen) return;
    byKey.current = false;
    document
      .querySelector<HTMLElement>(`[data-paper="${CSS.escape(chosen)}"]`)
      ?.focus({ preventScroll: true });
  }, [chosen]);
  const move = async (by: 1 | -1) => {
    let rows = loaded,
      more = query.hasNextPage;
    const at = () => rows.findIndex((one) => one.target_id === chosen);
    // The one after it, or its own place, may be further on than was read.
    const further = () => at() < 0 || (by === 1 && !rows[at() + 1]);
    for (let page = 0; more && page < PAGES_AHEAD && further(); page++) {
      const next = await query.fetchNextPage();
      rows = rowsOf(next.data);
      more = next.hasNextPage;
    }
    const next = rows[(at() < 0 ? rows.length : at()) + by];
    if (!next) return;
    byKey.current = true;
    select(next.target_id);
  };
  /** False where there is no other paper that way. */
  const step = (by: 1 | -1) => {
    const at = papers.findIndex((one) => one.target_id === chosen);
    if (!papers[at + by] && !(by === 1 && query.hasNextPage)) return false;
    if (!moving.current) {
      moving.current = true;
      void move(by).finally(() => {
        moving.current = false;
      });
    }
    return true;
  };
  return { only, query, papers, chosen, paper, select, step };
}
