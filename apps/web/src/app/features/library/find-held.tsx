import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type RefObject,
} from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type {
  Identifier,
  LibraryQuery,
  LiteratureSearchItem,
} from "@sciretriever/contracts";
import {
  emptyQuery,
  libraryCount,
  paperTitle,
  searchLibrary,
  withWords,
  type LibraryPage,
} from "../../data/library.js";
import { queryKeys, useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { PaperLine } from "../bibliography/PaperLine.js";
import { AddressLink } from "../retrieval/EvidenceLine.js";
import type { FindLine } from "./find-draft.js";
import {
  cleanLine,
  identifierKey,
  lineIdentifier,
  readLine,
} from "./find-lines.js";

/** Typing rests this long before the library is asked, as in the palette. */
const PAUSE_MS = 150;
/** The papers listed above the box. */
const LISTED = 3;
/** Papers read at once for the lines: more than they can name, repeats aside. */
const LINES_PAGE = 200;

/**
 * How papers found by identifier are asked for: the order says nothing, and
 * this one is read from the few that match, not by walking the whole library
 * from its newest paper as the usual “added-desc” is.
 */
const BY_IDENTIFIER = "title-asc";

/** Everything read here: stale once papers join the library or leave it. */
export const heldKey = [...queryKeys.library, "held"] as const;

const inLibrary = (): LibraryQuery => ({
  ...emptyQuery(),
  collection_scope: "collected",
});

/** What the library has for the line in the box. */
interface HeldAnswer {
  readonly query: LibraryQuery;
  readonly page: LibraryPage;
  /** The identifier the line was read as, by its key; null for words. */
  readonly key: string | null;
}
/** The line to ask about: none for an address nothing can be read from. */
function askable(typed: string): string {
  const text = cleanLine(typed),
    found = readLine(text);
  return found.kind === null && found.reason === "lookup-unsupported-url"
    ? ""
    : text;
}
/**
 * The library's papers for the line being written (page specs “‘找’球”): a
 * DOI, arXiv number or PMID by itself, anything else as the command palette
 * searches. The answer before stays while the next is read; null with
 * nothing to show: nothing to ask about, no answer yet, or one that failed.
 */
export function useHeldPapers(typed: string, open: boolean): HeldAnswer | null {
  const api = useApi();
  const text = askable(typed);
  // A box emptied begins a new run: what it had before is not shown again.
  const [{ words, run }, setSettled] = useState({ words: "", run: 0 });
  useEffect(() => {
    if (!text) {
      setSettled((now) => (now.words ? { words: "", run: now.run + 1 } : now));
      return;
    }
    const timer = setTimeout(
      () => setSettled((now) => ({ ...now, words: text })),
      PAUSE_MS,
    );
    return () => clearTimeout(timer);
  }, [text]);
  const answer = useQuery({
    queryKey: [...heldKey, "papers", run, words],
    queryFn: async ({ signal }): Promise<HeldAnswer> => {
      const id = lineIdentifier(readLine(words));
      const query = id
        ? { ...inLibrary(), identifiers: [id] }
        : withWords(inLibrary(), words);
      return {
        query,
        key: id && identifierKey(id),
        page: await searchLibrary(
          api,
          query,
          id ? BY_IDENTIFIER : "relevance",
          null,
          signal,
          LISTED,
        ),
      };
    },
    enabled: open && words !== "",
    retry: false,
    placeholderData: (before, asked) =>
      asked?.queryKey[3] === run ? before : undefined,
  });
  return (text && words && answer.data) || null;
}

/**
 * The library's papers the lines name by DOI, arXiv number or PMID, by the
 * identifier's key. All the lines are asked about together; taking one away
 * asks nothing, and a failed read says nothing.
 */
export function useHeldLines(
  lines: readonly FindLine[],
  open: boolean,
): ReadonlyMap<string, LiteratureSearchItem> {
  const api = useApi();
  const ids = lines.flatMap((line) => lineIdentifier(line.found) ?? []);
  const asked = useRef<readonly Identifier[]>([]);
  const known = new Set(asked.current.map(identifierKey));
  if (ids.some((id) => !known.has(identifierKey(id)))) asked.current = ids;
  const identifiers = asked.current;
  const answer = useQuery({
    queryKey: [...heldKey, "lines", identifiers.map(identifierKey)],
    queryFn: async ({ signal }) => {
      const papers = new Map<string, LiteratureSearchItem>();
      let cursor: string | null = null;
      do {
        const page: LibraryPage = await searchLibrary(
          api,
          { ...inLibrary(), identifiers },
          BY_IDENTIFIER,
          cursor,
          signal,
          LINES_PAGE,
        );
        for (const item of page.items)
          for (const id of item.literature.metadata.identifiers) {
            const key = identifierKey(id);
            if (!papers.has(key)) papers.set(key, item);
          }
        cursor = page.cursor;
      } while (
        cursor &&
        identifiers.some((id) => !papers.has(identifierKey(id)))
      );
      return papers;
    },
    enabled: open && ids.length > 0,
    retry: false,
    placeholderData: keepPreviousData,
  });
  return answer.data ?? NONE;
}
const NONE: ReadonlyMap<string, LiteratureSearchItem> = new Map();

/** A link that opens a paper to read; in another tab as any link does. */
export function HeldLink({
  item,
  ...link
}: { item: LiteratureSearchItem } & Pick<
  Parameters<typeof AddressLink>[0],
  "className" | "children"
>) {
  const shell = useShell();
  const id = item.literature.literature_id,
    title = paperTitle(item);
  return (
    <AddressLink
      {...link}
      title={title}
      parameters={{ literature: id, reader: null, layer: null }}
      onGo={() => shell.openPaper(id, undefined, undefined, title)}
    />
  );
}

/**
 * Gives the box the focus when the link that had it leaves with an answer:
 * the page would have it otherwise, and the keyboard would reach nothing.
 * The returned handlers go on what holds the links.
 */
export function useHeldFocus(input: RefObject<HTMLInputElement | null>) {
  const link = useRef<HTMLElement | null>(null);
  // Each time: which render takes the link away is not known beforehand.
  useLayoutEffect(() => {
    if (!link.current || link.current.isConnected) return;
    link.current = null;
    if (document.activeElement === document.body) input.current?.focus();
  });
  return {
    onFocus: (event: ReactFocusEvent<HTMLElement>) => {
      link.current = event.target;
    },
    // Left by the person; a link taken away is no longer on the page.
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      if (event.target.isConnected) link.current = null;
    },
  };
}

/** “库里 3 篇”; a count that is a bound says so. */
function heldWords({ total, truncated, scanIncomplete }: LibraryPage): string {
  const count = libraryCount(
    total,
    { truncated, incomplete: scanIncomplete },
    "篇",
  );
  if (!count) return "已查的部分里没有符合的文献";
  if (!total) return "库里没有找到";
  return /^\d/u.test(count) ? `库里 ${count}` : `库里${count}`;
}

/**
 * What the library has, above the box, so the box stays where it is while
 * this comes, goes and changes: how many, the first three, and a way to all
 * of them. ↑ comes here from the box, to the last; ↓ from there goes back.
 */
export function HeldPapers({
  answer: { page, query },
  list,
  input,
  focus,
  onAll,
}: {
  answer: HeldAnswer;
  list: RefObject<HTMLUListElement | null>;
  input: RefObject<HTMLInputElement | null>;
  focus: ReturnType<typeof useHeldFocus>;
  /** The page has gone to the search results. */
  onAll: () => void;
}) {
  const all = {
    view: "lib",
    literature: null,
    query: JSON.stringify(query),
  };
  return (
    <div className="find-held" {...focus}>
      <p className="find-held-count">
        <span role="status">{heldWords(page)}</span>
        {page.total > LISTED ? (
          <AddressLink
            className="find-link"
            parameters={all}
            onGo={() => {
              navigate(all, { clearSource: true });
              onAll();
            }}
          >
            全部列出
          </AddressLink>
        ) : null}
      </p>
      {page.items.length ? (
        <ul
          ref={list}
          aria-label="库里的文献"
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            const rows = [...event.currentTarget.querySelectorAll("a")];
            const at = rows.findIndex((row) => row === event.target);
            const to = at + (event.key === "ArrowDown" ? 1 : -1);
            (to < rows.length ? rows[to] : input.current)?.focus();
          }}
        >
          {page.items.map((item) => (
            <li key={item.literature.literature_id}>
              <HeldLink item={item} className="paper-line">
                <PaperLine item={item} />
              </HeldLink>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
